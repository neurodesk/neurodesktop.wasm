import {
  getBridge,
  type BridgeConnectorProgress,
  type BridgeOpenNeuroDataset,
  type BridgeOpenNeuroListing,
} from "./bridge.ts";
import { ACTIVE_TAB_CSS, BTN_CSS, formatBytes } from "./bids-ui.ts";

export function renderOpenNeuroDatasetList(
  resultsEl: HTMLElement,
  datasets: BridgeOpenNeuroDataset[],
  onOpenDataset: (id: string) => void,
): void {
  resultsEl.replaceChildren();
  if (!datasets.length) {
    const empty = document.createElement("div");
    empty.style.color = "var(--jp-ui-font-color2)";
    empty.textContent = "No matching datasets. Try a dataset ID such as ds000001.";
    resultsEl.append(empty);
    return;
  }
  for (const ds of datasets) {
    const card = document.createElement("div");
    card.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:6px;padding:8px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:4px;";

    const topRow = document.createElement("div");
    topRow.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:6px;";
    const idEl = document.createElement("strong");
    idEl.textContent = ds.id;
    const meta = document.createElement("span");
    meta.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
    const parts: string[] = [];
    if (ds.modalities.length) parts.push(ds.modalities.join(", "));
    if (ds.subjects !== undefined) parts.push(`${ds.subjects} subj`);
    meta.textContent = parts.join(" · ");
    topRow.append(idEl, meta);

    const nameEl = document.createElement("div");
    nameEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);line-height:1.35;";
    nameEl.textContent = ds.name;

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.textContent = "Browse Files";
    openBtn.style.cssText = `${BTN_CSS}align-self:flex-start;margin-top:2px;`;
    openBtn.addEventListener("click", () => onOpenDataset(ds.id));

    card.append(topRow, nameEl, openBtn);
    resultsEl.append(card);
  }
}

export function renderOpenNeuroFileRows(
  fileListEl: HTMLElement,
  listing: BridgeOpenNeuroListing,
  filters: { subject: string; modality: string; suffix: string; query: string },
  runDownload: (
    dest: string,
    size: number,
    openInNiivue: boolean,
    btn: HTMLButtonElement,
    doDownload: (
      onProgress: (p: BridgeConnectorProgress) => void,
      registerCancel: (cancel: () => void) => void,
    ) => Promise<string>,
  ) => Promise<void>,
): void {
  fileListEl.replaceChildren();
  const q = filters.query.trim().toLowerCase();
  const filtered = listing.files.filter((f) => {
    if (filters.subject && f.subject !== filters.subject) return false;
    if (filters.modality && f.modality !== filters.modality) return false;
    if (filters.suffix && !new RegExp(`_${filters.suffix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.`, "i").test(f.path)) {
      return false;
    }
    if (q && !f.path.toLowerCase().includes(q)) return false;
    return true;
  });

  if (!filtered.length) {
    const none = document.createElement("div");
    none.style.color = "var(--jp-ui-font-color2)";
    none.textContent = "No files match the current filters.";
    fileListEl.append(none);
    return;
  }

  for (const file of filtered.slice(0, 150)) {
    const row = document.createElement("div");
    row.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:4px;padding:5px 7px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:4px;";

    const pathEl = document.createElement("div");
    pathEl.style.cssText = "font-family:var(--jp-code-font-family);font-size:11px;word-break:break-all;";
    pathEl.textContent = file.path;

    const footer = document.createElement("div");
    footer.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:6px;";
    const sizeEl = document.createElement("span");
    sizeEl.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
    sizeEl.textContent = formatBytes(file.size);

    const btns = document.createElement("div");
    btns.style.cssText = "display:flex;gap:4px;";
    const dest = `${listing.id}/${file.path}`;

    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.textContent = "Download";
    dlBtn.style.cssText = BTN_CSS;
    dlBtn.addEventListener("click", () => {
      void runDownload(dest, file.size, false, dlBtn, (onProg, regCancel) =>
        getBridge().downloadOpenNeuroFile(listing.id, file.path, file.s3Key, onProg, regCancel));
    });
    btns.append(dlBtn);

    if (/\.nii(\.gz)?$/i.test(file.path)) {
      const viewBtn = document.createElement("button");
      viewBtn.type = "button";
      viewBtn.textContent = "View";
      viewBtn.title = "Download into /data and open in NiiVue";
      viewBtn.style.cssText = ACTIVE_TAB_CSS;
      viewBtn.addEventListener("click", () => {
        void runDownload(dest, file.size, true, viewBtn, (onProg, regCancel) =>
          getBridge().downloadOpenNeuroFile(listing.id, file.path, file.s3Key, onProg, regCancel));
      });
      btns.append(viewBtn);
    }

    footer.append(sizeEl, btns);
    row.append(pathEl, footer);
    fileListEl.append(row);
  }
}
