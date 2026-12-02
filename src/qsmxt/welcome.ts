/**
 * The Welcome tab: what the page is, the ways to start, how the guided flow goes, and tips. It is
 * a dock panel (not kept in the saved layout) opened first on each load unless the visitor turned
 * that off; the Layout menu's "Show welcome" brings it back.
 */
import type { Found } from "./recognise.ts";

export interface WelcomeHost {
  example(): void;
  uploadFiles(): void;
  uploadFolder(): void;
  openTui(): void;
  openShell(): void;
  designMask(): void;
  /** What QSMxT recognised in /data, newest first. */
  found(): Found[];
  /** The banner's next step, as text (empty when it has none). */
  nextStep(): string;
}

const SKIP_KEY = "qsmxt-welcome-skip";

/** Whether the Welcome tab opens when the page loads. */
export function welcomeOnStart(): boolean {
  try {
    return localStorage.getItem(SKIP_KEY) !== "1";
  } catch {
    return true;
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

function action(title: string, detail: string, run: () => void, id: string): HTMLButtonElement {
  const b = el("button", "welcome-action");
  b.type = "button";
  b.dataset.action = id;
  b.append(el("strong", "", title), el("span", "", detail));
  b.addEventListener("click", run);
  return b;
}

function link(text: string, href: string): HTMLAnchorElement {
  const a = el("a", "", text);
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener";
  return a;
}

export class Welcome {
  readonly element = el("div", "welcome");
  private readonly recent = el("section", "welcome-recent");

  constructor(private readonly host: WelcomeHost) {
    const h = host;
    const inner = el("div", "welcome-inner");
    const intro = el("p", "welcome-intro",
      "QSMxT runs entirely in your browser. Your files stay on your computer, in this tab's memory, until you download them.");

    const upload = el("div", "welcome-action welcome-upload");
    upload.append(el("strong", "", "Upload files or a folder"), el("span", "", "NIfTI, BIDS or DICOM"));
    const pick = el("span", "welcome-upload-buttons");
    for (const [label, run, id] of [["Files…", h.uploadFiles, "upload-files"], ["Folder…", h.uploadFolder, "upload-folder"]] as const) {
      const b = el("button", "", label);
      b.type = "button";
      b.dataset.action = id;
      b.addEventListener("click", () => run());
      pick.append(b);
    }
    upload.append(pick);

    const actions = el("div", "welcome-actions");
    actions.append(
      action("Try the example dataset", "A 5-echo 3D GRE scan, about 100 MB", () => h.example(), "example"),
      upload,
      action("Open the TUI", "Choose every setting, then run", () => h.openTui(), "tui"),
      action("Open the command line", "Type qsmxt commands", () => h.openShell(), "shell"),
      action("Design a mask", "See and tune the brain mask before QSM", () => h.designMask(), "mask"),
    );

    const steps = el("ol", "welcome-steps");
    for (const [title, text] of [
      ["Get data in", "the example, an upload, or files dragged onto the file list"],
      ["QSMxT recognises it", "DICOM, BIDS, or loose NIfTI, with a badge in the file list"],
      ["Convert if needed", "DICOM converts to BIDS in one click; loose NIfTI goes through Build BIDS, a guided builder"],
      ["Run QSM", "a preset from the banner, your own settings in the TUI, or a mask from the mask designer"],
      ["See the results", "the χ map and the rest open in a NiiVue viewer"],
      ["Download", "the results as a zip, with the methods text"],
    ]) {
      const li = el("li");
      li.append(el("strong", "", title), document.createTextNode(`: ${text}`));
      steps.append(li);
    }

    const tips = el("ul", "welcome-tips");
    for (const tip of [
      "Right-click a file or folder for what QSMxT can do with it.",
      "Drag a tab to split the panels any way you like.",
      "A single click previews a file; a double click keeps its tab open.",
      "Ctrl+S saves in the editors.",
      "The Layout menu (top right) resets the layout, and shows this tab again.",
    ]) tips.append(el("li", "", tip));

    const links = el("p", "welcome-links");
    links.append(link("QSMxT documentation", "https://qsmxt.github.io/QSMxT/"), document.createTextNode(" · "),
      link("qsmbly", "https://qsmbly.neurodesk.org/"), document.createTextNode(" (a simpler browser QSM app, if you want one result fast)"));

    const note = el("p", "welcome-note", "Works best in Chrome or Edge, which can also mount a folder from your computer.");

    const skip = el("label", "welcome-skip");
    const box = el("input");
    box.type = "checkbox";
    box.checked = !welcomeOnStart();
    box.addEventListener("change", () => {
      try {
        if (box.checked) localStorage.setItem(SKIP_KEY, "1");
        else localStorage.removeItem(SKIP_KEY);
      } catch {
        // Not kept: it shows again next time.
      }
    });
    skip.append(box, document.createTextNode(" Don't show on start (the Layout menu still has it)"));

    const head = el("h2", "welcome-title");
    const logo = el("img");
    logo.src = "brand/qsmxt.svg";
    logo.alt = "";
    head.append(logo, document.createTextNode("Welcome to QSMxT"));

    const columns = el("div", "welcome-columns");
    const how = el("section");
    how.append(el("h3", "", "How it works"), steps);
    const more = el("section");
    more.append(el("h3", "", "Tips"), tips);
    columns.append(how, more);

    inner.append(head, intro, actions, this.recent, columns, links, note, skip);
    this.element.append(inner);
    this.refresh();
  }

  /** Shows what is in /data now and the banner's next step. */
  refresh(): void {
    const found = this.host.found().slice(0, 5);
    const next = this.host.nextStep();
    this.recent.hidden = !found.length && !next;
    if (this.recent.hidden) return;
    const list = el("ul");
    for (const f of found) {
      const what = f.kind === "results" ? "QSMxT results" : f.kind === "bids" ? "BIDS dataset" : "DICOM folder";
      const status = f.kind === "results" ? "done" : f.status;
      const state = status === "checking" ? " (checking…)" : status === "failed" ? " (not usable)" : "";
      const li = el("li");
      li.append(el("code", "", f.path.replace(/^\/data\/?/, "") || "/data"), document.createTextNode(` · ${what}${state}`));
      list.append(li);
    }
    const children: Node[] = [el("h3", "", "In your workspace")];
    if (found.length) children.push(list);
    if (next) children.push(el("p", "welcome-next", `Next: ${next} (the banner above has the buttons)`));
    this.recent.replaceChildren(...children);
  }
}
