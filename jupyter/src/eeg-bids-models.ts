/**
 * Pure, zero-import BIDS EEG sidecar path helpers & lossless TSV document models:
 *  - `deriveBidsEventsPath`, `deriveBidsChannelsPath`, `parseBidsEventsTsv`
 *  - `LosslessBidsEventsModel` (BOM/CRLF/unknown-column/untouched-row preserving editor)
 *  - `LosslessBidsChannelsModel` (bad-channel editor with status/status_description support)
 *
 * ZERO runtime relative imports so Node 24 tests, `jupyter/src/eeg.ts`, and
 * `jupyter/src/cohort.ts` can share the exact same implementation cleanly.
 */

export interface ParsedBidsEvent {
  onsetSec: number;
  durationSec: number;
  label: string;
  source: "bids";
}

/**
 * Derives the exact BIDS entity-matched events sidecar path by replacing `_eeg.<ext>`
 * with `_events.tsv`. Returns `undefined` for non-BIDS filenames so unrelated runs are
 * never mis-annotated.
 */
export function deriveBidsEventsPath(recordingPath: string): string | undefined {
  const m = /^(.+)_eeg\.(?:edf|bdf|vhdr|set|fif)$/i.exec(recordingPath.trim());
  if (!m) return undefined;
  return `${m[1]}_events.tsv`;
}

export function deriveBidsChannelsPath(recordingPath: string): string | undefined {
  const m = /^(.+)_eeg\.(?:edf|bdf|vhdr|set|fif)$/i.exec(recordingPath.trim());
  if (!m) return undefined;
  return `${m[1]}_channels.tsv`;
}

export const MAX_BIDS_CHANNELS_BYTES = 2 * 1024 * 1024;
export const MAX_BIDS_CHANNELS_ROWS = 10_000;

export const MAX_BIDS_EVENTS_BYTES = 2 * 1024 * 1024;
export const MAX_BIDS_EVENTS_ROWS = 50_000;

export function parseBidsEventsTsv(text: string): { events: ParsedBidsEvent[]; truncated: boolean } {
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = cleaned.split(/\r?\n/);
  if (lines.length < 2) return { events: [], truncated: false };

  const header = lines[0].split("\t").map((col) => col.trim().toLowerCase());
  const onsetIdx = header.indexOf("onset");
  const durIdx = header.indexOf("duration");
  if (onsetIdx < 0) return { events: [], truncated: false };

  const labelIdx =
    header.indexOf("trial_type") >= 0
      ? header.indexOf("trial_type")
      : header.indexOf("value") >= 0
        ? header.indexOf("value")
        : header.indexOf("event_type") >= 0
          ? header.indexOf("event_type")
          : header.indexOf("description");

  const events: ParsedBidsEvent[] = [];
  let truncated = false;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    if (events.length >= MAX_BIDS_EVENTS_ROWS) {
      truncated = true;
      break;
    }
    const cols = line.split("\t");
    const onsetRaw = (cols[onsetIdx] ?? "").trim();
    if (!onsetRaw || onsetRaw.toLowerCase() === "n/a") continue;
    const onsetSec = Number(onsetRaw);
    if (!Number.isFinite(onsetSec)) continue;

    let durationSec = 0;
    if (durIdx >= 0) {
      const durRaw = (cols[durIdx] ?? "").trim();
      if (durRaw && durRaw.toLowerCase() !== "n/a") {
        const parsedDur = Number(durRaw);
        if (Number.isFinite(parsedDur) && parsedDur > 0) durationSec = parsedDur;
      }
    }

    let label = "event";
    if (labelIdx >= 0) {
      const rawLbl = (cols[labelIdx] ?? "").trim();
      if (rawLbl && rawLbl.toLowerCase() !== "n/a") label = rawLbl;
    }
    events.push({ onsetSec, durationSec, label, source: "bids" });
  }

  events.sort((a, b) => a.onsetSec - b.onsetSec);
  return { events, truncated };
}

// ---------------------------------------------------------------------------
// Lossless BIDS *_events.tsv Editor Model
// ---------------------------------------------------------------------------

export interface LosslessBidsEventRow {
  id: number;
  /** Original raw line preserved verbatim when untouched. */
  rawLine?: string;
  /** Parsed columns (maintained for edited/added rows). */
  cols: string[];
  onsetSec?: number;
  durationSec: number;
  label: string;
  editable: boolean;
  dirty: boolean;
}

function sanitizeTsvCell(text: string): string {
  return text.replace(/[\t\r\n]+/g, " ").trim() || "n/a";
}

/**
 * Lossless BIDS `*_events.tsv` document model that preserves exact raw headers,
 * column order, unknown columns, untouched rows (including `n/a` rows), BOM,
 * and CRLF/LF line endings. Refuses saving when truncated or malformed.
 */
export class LosslessBidsEventsModel {
  readonly headers: string[];
  readonly lineEnding: "\r\n" | "\n";
  readonly hasBom: boolean;
  readonly hadTrailingNewline: boolean;
  readonly onsetIdx: number;
  readonly durationIdx: number;
  labelIdx: number;
  readonly readOnlyReason?: string;

  private _rows: LosslessBidsEventRow[] = [];
  private _nextId = 1;
  private _dirty = false;

  private constructor(init: {
    headers: string[];
    lineEnding: "\r\n" | "\n";
    hasBom: boolean;
    hadTrailingNewline: boolean;
    onsetIdx: number;
    durationIdx: number;
    labelIdx: number;
    readOnlyReason?: string;
    rows: LosslessBidsEventRow[];
    nextId: number;
  }) {
    this.headers = init.headers;
    this.lineEnding = init.lineEnding;
    this.hasBom = init.hasBom;
    this.hadTrailingNewline = init.hadTrailingNewline;
    this.onsetIdx = init.onsetIdx;
    this.durationIdx = init.durationIdx;
    this.labelIdx = init.labelIdx;
    this.readOnlyReason = init.readOnlyReason;
    this._rows = init.rows;
    this._nextId = init.nextId;
  }

  static createEmpty(): LosslessBidsEventsModel {
    return new LosslessBidsEventsModel({
      headers: ["onset", "duration", "trial_type"],
      lineEnding: "\n",
      hasBom: false,
      hadTrailingNewline: true,
      onsetIdx: 0,
      durationIdx: 1,
      labelIdx: 2,
      rows: [],
      nextId: 1,
    });
  }

  static parse(rawText: string, options: { byteTruncated?: boolean } = {}): LosslessBidsEventsModel {
    const hasBom = rawText.charCodeAt(0) === 0xfeff;
    const text = hasBom ? rawText.slice(1) : rawText;
    const lineEnding: "\r\n" | "\n" = text.includes("\r\n") ? "\r\n" : "\n";
    const hadTrailingNewline = text.endsWith("\n");
    const rawLines = text.split(/\r?\n/);
    if (hadTrailingNewline && rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
      rawLines.pop();
    }

    if (rawLines.length === 0 || !rawLines[0].trim()) {
      return new LosslessBidsEventsModel({
        headers: ["onset", "duration", "trial_type"],
        lineEnding,
        hasBom,
        hadTrailingNewline: true,
        onsetIdx: 0,
        durationIdx: 1,
        labelIdx: 2,
        readOnlyReason: "Malformed events.tsv: empty file or missing header row.",
        rows: [],
        nextId: 1,
      });
    }

    const headers = rawLines[0].split("\t");
    const lower = headers.map((h) => h.trim().toLowerCase());
    const onsetIdx = lower.indexOf("onset");
    const durationIdx = lower.indexOf("duration");
    const labelIdx =
      lower.indexOf("trial_type") >= 0
        ? lower.indexOf("trial_type")
        : lower.indexOf("value") >= 0
          ? lower.indexOf("value")
          : lower.indexOf("event_type") >= 0
            ? lower.indexOf("event_type")
            : lower.indexOf("description");

    let readOnlyReason: string | undefined;
    if (options.byteTruncated) {
      readOnlyReason = `Events file exceeds ${MAX_BIDS_EVENTS_BYTES / (1024 * 1024)} MiB; opened read-only to prevent truncation on save.`;
    } else if (onsetIdx < 0) {
      readOnlyReason = "Malformed events.tsv: missing required 'onset' column.";
    }

    const rows: LosslessBidsEventRow[] = [];
    let nextId = 1;
    for (let i = 1; i < rawLines.length; i++) {
      const rawLine = rawLines[i];
      if (!rawLine) {
        rows.push({
          id: nextId++,
          rawLine,
          cols: [],
          durationSec: 0,
          label: "",
          editable: false,
          dirty: false,
        });
        continue;
      }
      if (rows.length >= MAX_BIDS_EVENTS_ROWS) {
        readOnlyReason ??= `Events file exceeds ${MAX_BIDS_EVENTS_ROWS.toLocaleString()} rows; opened read-only to prevent truncation on save.`;
        break;
      }
      const cols = rawLine.split("\t");
      const onsetRaw = onsetIdx >= 0 ? (cols[onsetIdx] ?? "").trim() : "";
      const onsetNum = onsetRaw && onsetRaw.toLowerCase() !== "n/a" ? Number(onsetRaw) : Number.NaN;
      const onsetSec = Number.isFinite(onsetNum) ? onsetNum : undefined;

      let durationSec = 0;
      if (durationIdx >= 0) {
        const durRaw = (cols[durationIdx] ?? "").trim();
        if (durRaw && durRaw.toLowerCase() !== "n/a") {
          const parsedDur = Number(durRaw);
          if (Number.isFinite(parsedDur) && parsedDur > 0) durationSec = parsedDur;
        }
      }

      let label = "event";
      if (labelIdx >= 0) {
        const rawLbl = (cols[labelIdx] ?? "").trim();
        if (rawLbl && rawLbl.toLowerCase() !== "n/a") label = rawLbl;
      }

      rows.push({
        id: nextId++,
        rawLine,
        cols,
        onsetSec,
        durationSec,
        label,
        editable: onsetSec !== undefined,
        dirty: false,
      });
    }

    return new LosslessBidsEventsModel({
      headers,
      lineEnding,
      hasBom,
      hadTrailingNewline,
      onsetIdx,
      durationIdx,
      labelIdx,
      readOnlyReason,
      rows,
      nextId,
    });
  }

  get canSave(): boolean {
    return !this.readOnlyReason;
  }

  get dirty(): boolean {
    return this._dirty;
  }

  markSaved(): void {
    this._dirty = false;
  }

  /** Returns all numeric-onset events sorted by onset for timeline display/editing. */
  events(): (ParsedBidsEvent & { id: number })[] {
    const out: (ParsedBidsEvent & { id: number })[] = [];
    for (const r of this._rows) {
      if (r.onsetSec === undefined) continue;
      out.push({
        id: r.id,
        onsetSec: r.onsetSec,
        durationSec: r.durationSec,
        label: r.label,
        source: "bids",
      });
    }
    out.sort((a, b) => a.onsetSec - b.onsetSec || a.id - b.id);
    return out;
  }

  private _ensureLabelColumn(): void {
    if (this.labelIdx >= 0) return;
    this.labelIdx = this.headers.length;
    this.headers.push("trial_type");
    for (const r of this._rows) {
      if (r.rawLine === "" && r.cols.length === 0) continue;
      const wasRagged = r.cols.length < this.labelIdx;
      while (r.cols.length < this.labelIdx) r.cols.push("n/a");
      r.cols.push("n/a");
      if (r.rawLine !== undefined) {
        r.rawLine = wasRagged ? r.cols.join("\t") : `${r.rawLine}\tn/a`;
      }
    }
  }

  addEvent(onsetSec: number, durationSec: number, label: string): number {
    if (!this.canSave) throw new Error(this.readOnlyReason);
    if (!Number.isFinite(onsetSec) || onsetSec < 0) throw new Error("Event onset must be a finite non-negative number.");
    const safeDur = Number.isFinite(durationSec) && durationSec >= 0 ? durationSec : 0;
    const safeLabel = sanitizeTsvCell(label);
    if (this.labelIdx < 0 && safeLabel && safeLabel !== "n/a") {
      this._ensureLabelColumn();
    }

    const cols = new Array<string>(this.headers.length).fill("n/a");
    cols[this.onsetIdx] = Number(onsetSec.toFixed(4)).toString();
    if (this.durationIdx >= 0) cols[this.durationIdx] = Number(safeDur.toFixed(4)).toString();
    if (this.labelIdx >= 0) cols[this.labelIdx] = safeLabel;

    const id = this._nextId++;
    this._rows.push({
      id,
      cols,
      onsetSec,
      durationSec: safeDur,
      label: safeLabel,
      editable: true,
      dirty: true,
    });
    this._dirty = true;
    return id;
  }

  updateEvent(id: number, patch: { onsetSec?: number; durationSec?: number; label?: string }): boolean {
    if (!this.canSave) throw new Error(this.readOnlyReason);
    const row = this._rows.find((r) => r.id === id);
    if (!row || !row.editable) return false;

    if (patch.label !== undefined) {
      const lblPre = sanitizeTsvCell(patch.label);
      if (this.labelIdx < 0 && lblPre && lblPre !== "n/a") {
        this._ensureLabelColumn();
      }
    }

    const nextCols = row.cols.slice();
    while (nextCols.length < this.headers.length) nextCols.push("n/a");

    if (patch.onsetSec !== undefined) {
      if (!Number.isFinite(patch.onsetSec) || patch.onsetSec < 0) {
        throw new Error("Event onset must be a finite non-negative number.");
      }
      row.onsetSec = patch.onsetSec;
      nextCols[this.onsetIdx] = Number(patch.onsetSec.toFixed(4)).toString();
    }
    if (patch.durationSec !== undefined) {
      const d = Number.isFinite(patch.durationSec) && patch.durationSec >= 0 ? patch.durationSec : 0;
      row.durationSec = d;
      if (this.durationIdx >= 0) nextCols[this.durationIdx] = Number(d.toFixed(4)).toString();
    }
    if (patch.label !== undefined) {
      const lbl = sanitizeTsvCell(patch.label);
      row.label = lbl;
      if (this.labelIdx >= 0) nextCols[this.labelIdx] = lbl;
    }

    row.cols = nextCols;
    row.rawLine = undefined; // force serialization from updated cols while preserving untouched columns
    row.dirty = true;
    this._dirty = true;
    return true;
  }

  deleteEvent(id: number): boolean {
    if (!this.canSave) throw new Error(this.readOnlyReason);
    const idx = this._rows.findIndex((r) => r.id === id);
    if (idx < 0) return false;
    this._rows.splice(idx, 1);
    this._dirty = true;
    return true;
  }

  serialize(): string {
    if (!this.canSave) throw new Error(this.readOnlyReason);
    const lines: string[] = [this.headers.join("\t")];
    for (const r of this._rows) {
      if (!r.dirty && r.rawLine !== undefined) {
        lines.push(r.rawLine);
      } else {
        lines.push(r.cols.join("\t"));
      }
    }
    const body = lines.join(this.lineEnding) + (this.hadTrailingNewline ? this.lineEnding : "");
    return this.hasBom ? `\ufeff${body}` : body;
  }
}

// ---------------------------------------------------------------------------
// Lossless BIDS *_channels.tsv Bad-Channel Editor Model
// ---------------------------------------------------------------------------

export interface LosslessBidsChannelRow {
  id: number;
  rawLine?: string;
  cols: string[];
  name: string;
  status: "good" | "bad";
  description: string;
  dirty: boolean;
}

/**
 * Lossless BIDS `*_channels.tsv` model that preserves BOM, CRLF/LF line endings,
 * header order, unknown columns, and untouched rows verbatim. When adding `status`
 * or `status_description` columns to a TSV that omitted them, pads every non-empty
 * row with `"n/a"` so column counts remain valid.
 */
export class LosslessBidsChannelsModel {
  readonly headers: string[];
  readonly lineEnding: "\r\n" | "\n";
  readonly hasBom: boolean;
  readonly hadTrailingNewline: boolean;
  readonly nameIdx: number;
  private _statusIdx: number;
  private _descIdx: number;
  readonly readOnlyReason?: string;

  private _rows: LosslessBidsChannelRow[] = [];
  private _nextId = 1;
  private _dirty = false;

  private constructor(init: {
    headers: string[];
    lineEnding: "\r\n" | "\n";
    hasBom: boolean;
    hadTrailingNewline: boolean;
    nameIdx: number;
    statusIdx: number;
    descIdx: number;
    readOnlyReason?: string;
    rows: LosslessBidsChannelRow[];
    nextId: number;
  }) {
    this.headers = init.headers;
    this.lineEnding = init.lineEnding;
    this.hasBom = init.hasBom;
    this.hadTrailingNewline = init.hadTrailingNewline;
    this.nameIdx = init.nameIdx;
    this._statusIdx = init.statusIdx;
    this._descIdx = init.descIdx;
    this.readOnlyReason = init.readOnlyReason;
    this._rows = init.rows;
    this._nextId = init.nextId;
  }

  static createFromChannels(
    channels: readonly { label: string; unit?: string; isEegEligible?: boolean }[],
  ): LosslessBidsChannelsModel {
    const headers = ["name", "type", "units", "status", "status_description"];
    const rows: LosslessBidsChannelRow[] = [];
    let nextId = 1;
    const seen = new Set<string>();
    for (const ch of channels) {
      const name = ch.label.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const type = ch.isEegEligible === false ? "MISC" : "EEG";
      const units = ch.unit?.trim() ? sanitizeTsvCell(ch.unit) : "n/a";
      rows.push({
        id: nextId++,
        cols: [sanitizeTsvCell(name), type, units, "good", "n/a"],
        name,
        status: "good",
        description: "",
        dirty: true,
      });
    }
    return new LosslessBidsChannelsModel({
      headers,
      lineEnding: "\n",
      hasBom: false,
      hadTrailingNewline: true,
      nameIdx: 0,
      statusIdx: 3,
      descIdx: 4,
      rows,
      nextId,
    });
  }

  static parse(rawText: string, options: { byteTruncated?: boolean } = {}): LosslessBidsChannelsModel {
    const hasBom = rawText.charCodeAt(0) === 0xfeff;
    const text = hasBom ? rawText.slice(1) : rawText;
    const lineEnding: "\r\n" | "\n" = text.includes("\r\n") ? "\r\n" : "\n";
    const hadTrailingNewline = text.endsWith("\n");
    const rawLines = text.split(/\r?\n/);
    if (hadTrailingNewline && rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
      rawLines.pop();
    }

    if (rawLines.length === 0 || !rawLines[0].trim()) {
      return new LosslessBidsChannelsModel({
        headers: ["name", "type", "units", "status", "status_description"],
        lineEnding,
        hasBom,
        hadTrailingNewline: true,
        nameIdx: 0,
        statusIdx: 3,
        descIdx: 4,
        readOnlyReason: "Malformed channels.tsv: empty file or missing header row.",
        rows: [],
        nextId: 1,
      });
    }

    const headers = rawLines[0].split("\t");
    const lower = headers.map((h) => h.trim().toLowerCase());
    const nameIdx = lower.indexOf("name");
    const statusIdx = lower.indexOf("status");
    const descIdx = lower.indexOf("status_description");

    let readOnlyReason: string | undefined;
    if (options.byteTruncated) {
      readOnlyReason = `Channels file exceeds ${MAX_BIDS_CHANNELS_BYTES / (1024 * 1024)} MiB; opened read-only to prevent truncation on save.`;
    } else if (nameIdx < 0) {
      readOnlyReason = "Malformed channels.tsv: missing required 'name' column.";
    }

    const rows: LosslessBidsChannelRow[] = [];
    let nextId = 1;
    for (let i = 1; i < rawLines.length; i++) {
      const rawLine = rawLines[i];
      if (!rawLine) {
        rows.push({
          id: nextId++,
          rawLine,
          cols: [],
          name: "",
          status: "good",
          description: "",
          dirty: false,
        });
        continue;
      }
      if (rows.length >= MAX_BIDS_CHANNELS_ROWS) {
        readOnlyReason ??= `Channels file exceeds ${MAX_BIDS_CHANNELS_ROWS.toLocaleString()} rows; opened read-only to prevent truncation on save.`;
        break;
      }
      const cols = rawLine.split("\t");
      const name = nameIdx >= 0 ? (cols[nameIdx] ?? "").trim() : "";
      const rawStatus = statusIdx >= 0 ? (cols[statusIdx] ?? "").trim().toLowerCase() : "good";
      const status: "good" | "bad" = rawStatus === "bad" ? "bad" : "good";
      const rawDesc = descIdx >= 0 ? (cols[descIdx] ?? "").trim() : "";
      const description = rawDesc && rawDesc.toLowerCase() !== "n/a" ? rawDesc : "";
      rows.push({
        id: nextId++,
        rawLine,
        cols,
        name,
        status,
        description,
        dirty: false,
      });
    }

    return new LosslessBidsChannelsModel({
      headers,
      lineEnding,
      hasBom,
      hadTrailingNewline,
      nameIdx,
      statusIdx,
      descIdx,
      readOnlyReason,
      rows,
      nextId,
    });
  }

  get canSave(): boolean {
    return !this.readOnlyReason;
  }

  get dirty(): boolean {
    return this._dirty;
  }

  get statusIdx(): number {
    return this._statusIdx;
  }

  get descIdx(): number {
    return this._descIdx;
  }

  markSaved(): void {
    this._dirty = false;
  }

  /** Returns the set of exact trimmed channel names marked `bad`. */
  badChannelNames(): Set<string> {
    const out = new Set<string>();
    for (const r of this._rows) {
      if (r.name && r.status === "bad") out.add(r.name);
    }
    return out;
  }

  getStatus(name: string): { status: "good" | "bad"; description: string } {
    const key = name.trim();
    for (let i = this._rows.length - 1; i >= 0; i--) {
      if (this._rows[i].name === key) {
        return { status: this._rows[i].status, description: this._rows[i].description };
      }
    }
    return { status: "good", description: "" };
  }

  private _ensureColumn(colName: string, defaultVal: string): number {
    const existing = this.headers.findIndex((h) => h.trim().toLowerCase() === colName.toLowerCase());
    if (existing >= 0) return existing;
    const newIdx = this.headers.length;
    this.headers.push(colName);
    for (const r of this._rows) {
      if (!r.name && r.cols.length === 0) continue;
      while (r.cols.length < newIdx) r.cols.push("n/a");
      r.cols.push(defaultVal);
      r.rawLine = undefined;
      r.dirty = true;
    }
    return newIdx;
  }

  setChannelStatus(
    name: string,
    status: "good" | "bad",
    description?: string,
    fallbackMeta?: { unit?: string; isEegEligible?: boolean },
  ): boolean {
    if (!this.canSave) throw new Error(this.readOnlyReason);
    const key = name.trim();
    if (!key) return false;

    if (this._statusIdx < 0) {
      this._statusIdx = this._ensureColumn("status", "good");
    }
    const cleanDesc = description !== undefined ? description.replace(/[\t\r\n]+/g, " ").trim() : undefined;
    if (cleanDesc && this._descIdx < 0) {
      this._descIdx = this._ensureColumn("status_description", "n/a");
    }

    let matched = false;
    for (const r of this._rows) {
      if (r.name !== key) continue;
      matched = true;
      const nextCols = r.cols.slice();
      while (nextCols.length < this.headers.length) nextCols.push("n/a");
      nextCols[this._statusIdx] = status;
      if (cleanDesc !== undefined && this._descIdx >= 0) {
        nextCols[this._descIdx] = cleanDesc || "n/a";
        r.description = cleanDesc;
      } else if (status === "good" && description === undefined && this._descIdx >= 0) {
        nextCols[this._descIdx] = "n/a";
        r.description = "";
      }
      r.status = status;
      r.cols = nextCols;
      r.rawLine = undefined;
      r.dirty = true;
    }

    if (!matched) {
      const cols = new Array<string>(this.headers.length).fill("n/a");
      cols[this.nameIdx] = sanitizeTsvCell(key);
      cols[this._statusIdx] = status;
      if (this._descIdx >= 0) cols[this._descIdx] = cleanDesc || "n/a";
      const typeIdx = this.headers.findIndex((h) => h.trim().toLowerCase() === "type");
      if (typeIdx >= 0) cols[typeIdx] = fallbackMeta?.isEegEligible === false ? "MISC" : "EEG";
      const unitIdx = this.headers.findIndex((h) => h.trim().toLowerCase() === "units");
      if (unitIdx >= 0 && fallbackMeta?.unit) cols[unitIdx] = sanitizeTsvCell(fallbackMeta.unit);
      this._rows.push({
        id: this._nextId++,
        cols,
        name: key,
        status,
        description: cleanDesc ?? "",
        dirty: true,
      });
    }

    this._dirty = true;
    return true;
  }

  serialize(): string {
    if (!this.canSave) throw new Error(this.readOnlyReason);
    const lines: string[] = [this.headers.join("\t")];
    for (const r of this._rows) {
      if (!r.dirty && r.rawLine !== undefined) {
        lines.push(r.rawLine);
      } else if (r.cols.length === 0 && r.rawLine !== undefined) {
        lines.push(r.rawLine);
      } else {
        const padded = r.cols.slice();
        while (padded.length < this.headers.length) padded.push("n/a");
        lines.push(padded.join("\t"));
      }
    }
    const body = lines.join(this.lineEnding) + (this.hadTrailingNewline ? this.lineEnding : "");
    return this.hasBom ? `\ufeff${body}` : body;
  }
}
