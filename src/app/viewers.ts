import type { MountedCodeEditor } from "./editor.ts";

export interface View {
  element: HTMLElement;
  focus?: () => void;
  /** Called when the tab becomes visible. */
  shown?: () => void;
  /** Called when switching away from the tab. */
  hidden?: () => void;
  dispose?: () => void;
}

const VOLUME = /\.(nii(\.gz)?|mgz|mgh|nrrd|nhdr|mha|mhd|head|mif(\.gz)?)$/i;
const MESH = /\.(gii|obj|stl|vtk|mz3|ply|pial|white|inflated|sphere|smoothwm|trk|tck|trx)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;
const TEXT = /\.(txt|log|md|markdown|json|csv|tsv|py|sh|m|r|jl|js|ts|yaml|yml|toml|ini|cfg|conf|xml|bvec|bval|tex|lua|c|h|cpp|rs|mat\.txt)$/i;
const MAX_TEXT = 4 * 1024 * 1024;
const MAX_ROWS = 5000;

export const NIIVUE = new RegExp(`${VOLUME.source}|${MESH.source}`, "i");

function mime(name: string): string {
  const extension = name.toLowerCase().split(".").pop() ?? "";
  return ({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
    bmp: "image/bmp", svg: "image/svg+xml", pdf: "application/pdf", html: "text/html", htm: "text/html" } as Record<string, string>)[extension]
    ?? "application/octet-stream";
}

function looksLikeText(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, 8192);
  if (sample.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample.subarray(0, Math.max(0, sample.length - 4)));
    return true;
  } catch {
    return false;
  }
}

function text(bytes: Uint8Array): string {
  const decoded = new TextDecoder().decode(bytes.subarray(0, MAX_TEXT));
  return bytes.length > MAX_TEXT ? `${decoded}\n… (first ${MAX_TEXT / 1024 / 1024} MB shown)` : decoded;
}

function pre(content: string): View {
  const element = document.createElement("pre");
  element.className = "view-text";
  element.textContent = content;
  return { element };
}

/** Renders untrusted HTML in a frame with no access to the page. */
function frame(html: string, scripts = false): View {
  const element = document.createElement("iframe");
  element.className = "view-frame";
  element.sandbox.value = scripts ? "allow-scripts" : "";
  element.srcdoc = html;
  return { element };
}

function table(source: string, separator: string): View {
  const element = document.createElement("div");
  element.className = "view-table";
  const rows = source.split(/\r?\n/).filter((line) => line.length);
  const parse = (line: string) => {
    const cells: string[] = [];
    let cell = "";
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (quoted) {
        if (char === '"' && line[i + 1] === '"') { cell += '"'; i++; }
        else if (char === '"') quoted = false;
        else cell += char;
      } else if (char === '"') quoted = true;
      else if (char === separator) { cells.push(cell); cell = ""; }
      else cell += char;
    }
    cells.push(cell);
    return cells;
  };
  const grid = document.createElement("table");
  for (const [index, line] of rows.slice(0, MAX_ROWS).entries()) {
    const row = grid.insertRow();
    for (const value of parse(line)) {
      const cell = document.createElement(index === 0 ? "th" : "td");
      cell.textContent = value;
      row.append(cell);
    }
  }
  element.append(grid);
  if (rows.length > MAX_ROWS) {
    const more = document.createElement("p");
    more.className = "muted";
    more.textContent = `First ${MAX_ROWS} of ${rows.length} rows shown.`;
    element.append(more);
  }
  return { element };
}

function niivue(bytes: Uint8Array, name: string): View {
  const element = document.createElement("div");
  element.className = "view-niivue";
  const canvas = document.createElement("canvas");
  const status = document.createElement("div");
  status.className = "muted";
  status.style.cssText = "position:absolute;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;";
  status.textContent = `Loading NiiVue for ${name}…`;
  element.append(canvas, status);

  const url = URL.createObjectURL(new Blob([bytes.slice()]));
  let nv: import("@niivue/niivue").Niivue | undefined;
  let started = false;
  let disposed = false;

  return {
    element,
    shown: () => {
      if (disposed) return;
      if (nv) {
        nv.resizeListener();
        return;
      }
      if (started) return;
      started = true;
      void (async () => {
        const { Niivue } = await import("@niivue/niivue");
        if (disposed) return;
        const instance = new Niivue({ backColor: [0.08, 0.09, 0.11, 1], show3Dcrosshair: true, dragAndDropEnabled: false });
        nv = instance;
        await instance.attachToCanvas(canvas);
        if (disposed) return;
        status.remove();
        if (MESH.test(name)) {
          instance.setSliceType(instance.sliceTypeRender);
          await instance.loadMeshes([{ url, name }]);
        } else {
          instance.setSliceType(instance.sliceTypeMultiplanar);
          await instance.loadVolumes([{ url, name, colormap: "gray" }]);
        }
      })().catch((error) => {
        if (disposed) return;
        element.replaceChildren(pre(`NiiVue could not open ${name}: ${error instanceof Error ? error.message : error}`).element);
      });
    },
    dispose: () => {
      disposed = true;
      nv = undefined;
      URL.revokeObjectURL(url);
    },
  };
}

function binary(bytes: Uint8Array, name: string): View {
  const lines = [`${name} · ${bytes.length.toLocaleString()} bytes · no viewer for this type`, ""];
  for (let offset = 0; offset < Math.min(bytes.length, 512); offset += 16) {
    const row = [...bytes.subarray(offset, offset + 16)];
    lines.push(`${offset.toString(16).padStart(6, "0")}  ${row.map((b) => b.toString(16).padStart(2, "0")).join(" ").padEnd(48)}  ${row.map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".")).join("")}`);
  }
  return pre(lines.join("\n"));
}

/** A view for a workspace file, chosen by its name and contents. */
export function viewFor(name: string, bytes: Uint8Array): View {
  if (NIIVUE.test(name)) return niivue(bytes, name);
  if (IMAGE.test(name) || /\.pdf$/i.test(name)) {
    const url = URL.createObjectURL(new Blob([bytes.slice()], { type: mime(name) }));
    const element = document.createElement(/\.pdf$/i.test(name) ? "iframe" : "img") as HTMLImageElement | HTMLIFrameElement;
    element.className = element instanceof HTMLImageElement ? "view-image" : "view-frame";
    element.src = url;
    return { element, dispose: () => URL.revokeObjectURL(url) };
  }
  if (/\.html?$/i.test(name)) return frame(text(bytes), true);
  if (!TEXT.test(name) && !looksLikeText(bytes)) return binary(bytes, name);
  const content = text(bytes);
  if (/\.(md|markdown)$/i.test(name)) {
    const mdStyle = `<style>
      body{font:15px/1.6 system-ui,sans-serif;max-width:860px;margin:24px auto;padding:0 20px;color:#e6e8ec;background:#111318}
      a{color:#5aa9ff}code,pre{background:#1a1d24;border-radius:4px}pre{padding:10px;overflow:auto}code{padding:1px 4px}
      table{border-collapse:collapse}td,th{border:1px solid #2c313b;padding:4px 8px}img{max-width:100%}</style>`;
    const view = frame(`<!doctype html><meta charset="utf-8">${mdStyle}<p style="color:#9aa1ad">Rendering Markdown…</p>`);
    const iframe = view.element as HTMLIFrameElement;
    let disposed = false;
    void import("marked").then(({ marked }) => {
      if (disposed) return;
      const body = marked.parse(content, { async: false });
      iframe.srcdoc = `<!doctype html><meta charset="utf-8">${mdStyle}${body}`;
    }).catch(() => {
      if (disposed) return;
      iframe.srcdoc = `<!doctype html><meta charset="utf-8">${mdStyle}<pre>${content.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`;
    });
    return {
      element: iframe,
      dispose: () => { disposed = true; },
    };
  }
  if (/\.csv$/i.test(name)) return table(content, ",");
  if (/\.tsv$/i.test(name)) return table(content, "\t");
  if (/\.json$/i.test(name)) {
    try {
      return pre(JSON.stringify(JSON.parse(content), null, 2));
    } catch {
      return pre(content);
    }
  }
  return pre(content);
}

/** Whether a file can be edited as text in the page. */
export function editable(name: string, bytes: Uint8Array): boolean {
  return !NIIVUE.test(name) && !IMAGE.test(name) && !/\.pdf$/i.test(name) && bytes.length <= MAX_TEXT &&
    (TEXT.test(name) || /\.html?$/i.test(name) || looksLikeText(bytes));
}

/**
 * A code editor with syntax highlighting chosen by file name. `save`
 * receives the new contents (Ctrl+S or ⌘S). Loads CodeMirror lazily on first open.
 */
export function editor(
  name: string,
  bytes: Uint8Array,
  save: (bytes: Uint8Array) => void,
  changed: (dirty: boolean) => void,
): View & { save(): void } {
  const element = document.createElement("div");
  element.className = "view-editor";
  const loading = document.createElement("p");
  loading.className = "muted";
  loading.style.padding = "12px";
  loading.textContent = `Loading editor for ${name}…`;
  element.append(loading);

  let mounted: MountedCodeEditor | undefined;
  let disposed = false;
  let wantFocus = false;

  void import("./editor.ts")
    .then(({ mountCodeEditor }) => {
      if (disposed) return;
      mounted = mountCodeEditor(element, name, bytes, save, changed);
      if (wantFocus) mounted.focus();
    })
    .catch((error) => {
      if (disposed) return;
      element.replaceChildren(pre(`Could not load editor for ${name}: ${error instanceof Error ? error.message : error}`).element);
    });

  return {
    element,
    shown: () => mounted?.measure(),
    dispose: () => {
      disposed = true;
      mounted?.destroy();
      mounted = undefined;
    },
    save: () => mounted?.save(),
    focus: () => {
      wantFocus = true;
      mounted?.focus();
    },
  };
}
