import type { JupyterFrontEnd } from "@jupyterlab/application";
import { errorMessage, getBridge } from "./bridge.ts";
import {
  isBadEventLabel,
  type ChannelDerivation,
  type EegFilterConfig,
  type EegMontageMode,
} from "./eeg-dsp.ts";
import type { EegRecording } from "./eeg-parsers.ts";
import type { AnalysisDrawerMode, MarkerSourceMode } from "./eeg-viewer-dom.ts";

export interface OpenEegNotebookParams {
  path: string;
  commands: JupyterFrontEnd["commands"];
  recording: EegRecording;
  montage: EegMontageMode;
  startSec: number;
  windowSec: number;
  filter: EegFilterConfig;
  demean: boolean;
  chPage: number;
  chPerPage: number;
  derivations: readonly ChannelDerivation[];
  carPoolIndices: readonly number[];
  badChannels: readonly string[];
  goodTopoLabels: readonly string[];
  markerSource: MarkerSourceMode;
  excludeBadSegments: boolean;
  bidsEventsDirty: boolean;
  bidsEventsExistsOnDisk: boolean;
  bidsEventsPath?: string;
  bidsChannelsExistsOnDisk: boolean;
  bidsChannelsPath?: string;
  psdChannelId: string;
  analysisMode: AnalysisDrawerMode;
  erpTrialType: string;
  erpCompareTrialType: string;
  erpRejectUv: number;
  erpTopoEnabled: boolean;
  erpTopoLatencyMs: number;
  onInfo: (msg: string) => void;
  onEventsStatus: (msg: string) => void;
}

/**
 * Generates a reproducible Pyodide/MNE-style EEG analysis `.ipynb` reflecting
 * the viewer's exact montage, filters, BAD masking, channel exclusions, and ERP/ERSP
 * settings, writes it to `/data`, and opens it in JupyterLab.
 */
export async function openEegAnalysisNotebook(params: OpenEegNotebookParams): Promise<void> {
  const { recording } = params;
  if (params.bidsEventsDirty) {
    params.onEventsStatus(
      "Note: unsaved *_events.tsv edits are NOT included in the notebook — click Save *_events.tsv first.",
    );
  }
  try {
    const bridge = getBridge();
    const chLabelByIdx = new Map(recording.channels.map((c) => [c.index, c.label]));
    const carIndices = params.montage === "car" ? [...params.carPoolIndices] : [];
    const carIndexSet = new Set(carIndices);
    const startCh = params.chPage * params.chPerPage;
    const visibleDerivs = params.derivations.slice(startCh, startCh + params.chPerPage);
    const psdDeriv = params.derivations.find((d) => d.id === params.psdChannelId);
    const exportDerivs = [...visibleDerivs];
    if (psdDeriv && !exportDerivs.some((d) => d.id === psdDeriv.id)) {
      exportDerivs.push(psdDeriv);
    }
    const structuredDerivs = exportDerivs
      .map((d) => {
        const primary = chLabelByIdx.get(d.posIdx);
        if (!primary) return undefined;
        const secondary = d.negIdx !== undefined ? chLabelByIdx.get(d.negIdx) : undefined;
        const kind: "raw" | "bipolar" | "car" =
          secondary !== undefined
            ? "bipolar"
            : params.montage === "car" && carIndexSet.size >= 2 && carIndexSet.has(d.posIdx)
              ? "car"
              : "raw";
        return { label: d.label, kind, primary, ...(secondary ? { secondary } : {}) };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    const carPool =
      carIndices.length >= 2
        ? carIndices.map((idx) => chLabelByIdx.get(idx)).filter((lbl): lbl is string => Boolean(lbl))
        : undefined;
    const fileMarkersForNb =
      (params.markerSource === "file" || params.markerSource === "both") && recording.markers.length > 0
        ? recording.markers
            .slice(0, 5000)
            .map((m) => ({ onsetSec: m.onsetSec, durationSec: Math.max(0, m.durationSec ?? 0), label: m.label }))
        : undefined;
    const fileBadIntervalsForNb: [number, number][] = [];
    for (const m of recording.markers) {
      if (fileBadIntervalsForNb.length >= 5000) break;
      const dur = Math.max(0, m.durationSec ?? 0);
      if (dur > 0 && isBadEventLabel(m.label)) {
        fileBadIntervalsForNb.push([m.onsetSec, m.onsetSec + dur]);
      }
    }
    const hasAnyErpEvents = Boolean(
      (params.bidsEventsExistsOnDisk && (params.markerSource === "bids" || params.markerSource === "both")) ||
        (fileMarkersForNb && fileMarkersForNb.length > 0),
    );
    const { buildEegAnalysisNotebook } = await import(
      /* webpackChunkName: "nd-eeg-nb" */ "./eeg-notebook.ts"
    );
    const nb = buildEegAnalysisNotebook({
      recordingPath: params.path,
      format: recording.format,
      discontinuous: recording.discontinuous,
      montage: params.montage,
      startSec: params.startSec,
      windowSec: params.windowSec,
      highPassHz: params.filter.highPassHz,
      lowPassHz: params.filter.lowPassHz,
      notchHz: params.filter.notchHz,
      demean: params.demean,
      channels: structuredDerivs.map((d) => d.label),
      derivations: structuredDerivs,
      carPool,
      badChannels: params.badChannels.length ? [...params.badChannels] : undefined,
      channelsTsvPath: params.bidsChannelsExistsOnDisk ? params.bidsChannelsPath : undefined,
      psdChannel: psdDeriv?.label ?? structuredDerivs[0]?.label,
      eventsTsvPath: params.bidsEventsExistsOnDisk ? params.bidsEventsPath : undefined,
      excludeBadSegments: params.excludeBadSegments,
      fileBadIntervals: fileBadIntervalsForNb.length > 0 ? fileBadIntervalsForNb : undefined,
      erp: hasAnyErpEvents
        ? {
            channel: psdDeriv?.label ?? structuredDerivs[0]?.label,
            trialType: params.erpTrialType,
            ...(params.erpTrialType && params.erpCompareTrialType && params.erpCompareTrialType !== params.erpTrialType
              ? { trialTypeB: params.erpCompareTrialType }
              : {}),
            preSec: 0.2,
            postSec: 0.8,
            rejectPeakToPeakUv: params.erpRejectUv,
            markerSource: params.markerSource,
            fileEvents: fileMarkersForNb,
            ...(params.analysisMode === "ersp" ? { includeErsp: true, erspPreSec: 0.6, erspPostSec: 1.0 } : {}),
            ...(params.erpTopoEnabled && params.goodTopoLabels.length >= 4
              ? {
                  topomapChannels: [...params.goodTopoLabels],
                  topomapLatencyMs: params.erpTopoLatencyMs,
                }
              : {}),
          }
        : undefined,
    });
    const slash = params.path.lastIndexOf("/");
    const dir = slash >= 0 ? params.path.slice(0, slash) : "";
    const leaf = (slash >= 0 ? params.path.slice(slash + 1) : params.path).replace(/\.[^.]+$/, "");
    const safeLeaf = leaf.replace(/[^A-Za-z0-9._-]+/g, "_") || "eeg";
    const nbPath = await bridge.unique(dir, `${safeLeaf}_analysis.ipynb`);
    await bridge.write(nbPath, new TextEncoder().encode(JSON.stringify(nb, null, 2)));
    await params.commands.execute("filebrowser:refresh").catch(() => {});
    await params.commands.execute("docmanager:open", { path: nbPath });
    params.onInfo(
      `Opened Pyodide EEG analysis notebook: /data/${nbPath}${params.bidsEventsDirty ? " (warning: unsaved event edits excluded)" : ""}`,
    );
  } catch (err) {
    params.onInfo(`Could not create EEG notebook: ${errorMessage(err)}`);
  }
}
