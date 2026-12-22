import {
  getBridge,
  type BridgeBidsListingItem,
  type BridgeBidsSubsetPlan,
  type BridgeConnectorProgress,
  type BridgePublicS3Listing,
  type BridgeZenodoListing,
  type BridgeZenodoRecord,
} from "./bridge.ts";
import { ACTIVE_TAB_CSS, BTN_CSS, formatBytes, INPUT_CSS, PRIMARY_CSS } from "./bids-ui.ts";

export interface S3FilterState {
  subFilter: string;
  modFilter: string;
  suffixFilter: string;
  nextPlanSeq: () => number;
  currentPlanSeq: () => number;
}

export type RunDownloadFn = (
  dest: string,
  expectedSize: number,
  openAfter: boolean,
  btn: HTMLButtonElement,
  fn: (
    onProg: (p: BridgeConnectorProgress) => void,
    regCancel: (cancel: () => void) => void,
  ) => Promise<string>,
) => Promise<void>;

export type RunSubsetDownloadFn = (
  plan: BridgeBidsSubsetPlan,
  source: "openneuro" | "s3",
  opts: { datasetId?: string; bucketUrl?: string; destRoot: string },
  btn: HTMLButtonElement,
  postBar: HTMLDivElement,
) => Promise<void>;

/**
 * Renders the public S3 BIDS subset planner and file list inside `container`.
 */
export function renderS3Listing(options: {
  container: HTMLDivElement;
  listing: BridgePublicS3Listing | undefined;
  state: S3FilterState;
  runDownload: RunDownloadFn;
  runSubsetDownload: RunSubsetDownloadFn;
}): void {
  const { container, listing, state, runDownload, runSubsetDownload } = options;
  container.replaceChildren();
  if (!listing || !listing.files.length) {
    const empty = document.createElement("div");
    empty.style.color = "var(--jp-ui-font-color2)";
    empty.textContent = "No objects matched that S3 bucket/prefix.";
    container.append(empty);
    return;
  }

  const s3Items: BridgeBidsListingItem[] = listing.files.map((f) => ({
    relPath: f.relPath,
    remoteKey: f.key,
    size: f.size,
  }));

  const subsetCard = document.createElement("div");
  subsetCard.style.cssText =
    "border:1px solid var(--jp-border-color2);border-radius:6px;padding:6px 8px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:5px;";
  const s3FilterRow = document.createElement("div");
  s3FilterRow.style.cssText = "display:flex;gap:4px;";
  const s3SubSel = document.createElement("select");
  s3SubSel.style.cssText = `${INPUT_CSS}flex:1;min-width:0;font-size:11px;`;
  s3SubSel.setAttribute("aria-label", "S3 BIDS subject filter");
  const s3ModSel = document.createElement("select");
  s3ModSel.style.cssText = `${INPUT_CSS}flex:1;min-width:0;font-size:11px;`;
  s3ModSel.setAttribute("aria-label", "S3 BIDS modality filter");
  const s3SufSel = document.createElement("select");
  s3SufSel.style.cssText = `${INPUT_CSS}flex:1;min-width:0;font-size:11px;`;
  s3SufSel.setAttribute("aria-label", "S3 BIDS suffix filter");
  s3FilterRow.append(s3SubSel, s3ModSel, s3SufSel);

  const s3ActionRow = document.createElement("div");
  s3ActionRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;";
  const s3Summary = document.createElement("div");
  s3Summary.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);flex:1;min-width:0;";
  s3Summary.textContent = "Planning S3 BIDS subset…";
  const s3DlBtn = document.createElement("button");
  s3DlBtn.type = "button";
  s3DlBtn.textContent = "Download Subset";
  s3DlBtn.setAttribute("data-testid", "nd-s3-subset-download");
  s3DlBtn.style.cssText = PRIMARY_CSS;
  s3DlBtn.disabled = true;
  s3ActionRow.append(s3Summary, s3DlBtn);

  const s3Warn = document.createElement("div");
  s3Warn.style.cssText = "font-size:10px;color:var(--jp-warn-color1, #ed6c02);line-height:1.35;display:none;";
  const s3PostBar = document.createElement("div");
  s3PostBar.style.cssText = "display:none;flex-wrap:wrap;gap:5px;";

  subsetCard.append(s3FilterRow, s3ActionRow, s3Warn, s3PostBar);
  container.append(subsetCard);

  let activeS3Plan: BridgeBidsSubsetPlan | undefined;
  const refreshS3Plan = async () => {
    const seq = state.nextPlanSeq();
    const plan = await getBridge().planBidsSubset(s3Items, listing.truncated, {
      subjects: state.subFilter ? [state.subFilter] : [],
      modalities: state.modFilter ? [state.modFilter] : [],
      suffixes: state.suffixFilter ? [state.suffixFilter] : [],
    });
    if (seq !== state.currentPlanSeq()) return;
    activeS3Plan = plan;

    if (s3SubSel.options.length === 0) {
      s3SubSel.append(new Option(`All subjects (${plan.subjects.length})`, ""));
      for (const s of plan.subjects) s3SubSel.append(new Option(s, s));
      s3SubSel.value = state.subFilter;
    }
    if (s3ModSel.options.length === 0) {
      s3ModSel.append(new Option(`All modalities (${plan.modalities.length})`, ""));
      for (const m of plan.modalities) s3ModSel.append(new Option(m, m));
      s3ModSel.value = state.modFilter;
    }
    if (s3SufSel.options.length === 0) {
      s3SufSel.append(new Option(`All suffixes (${plan.suffixes.length})`, ""));
      for (const sf of plan.suffixes) s3SufSel.append(new Option(sf, sf));
      s3SufSel.value = state.suffixFilter;
    }

    s3Summary.textContent =
      `${plan.items.length} file(s) (${plan.matchedCount} matched + ${plan.companionCount} sidecars) · ${formatBytes(plan.totalBytes)}`;
    if (plan.truncatedBlocked) {
      s3Warn.textContent = plan.blockReason ?? "Listing truncated — narrow the S3 prefix first.";
      s3Warn.style.display = "block";
      s3DlBtn.disabled = true;
    } else if (plan.exceedsBudget) {
      s3Warn.textContent = `Exceeds ${formatBytes(plan.budgetBytes)} batch budget — narrow your filter.`;
      s3Warn.style.display = "block";
      s3DlBtn.disabled = true;
    } else if (plan.exceedsMaxFiles) {
      s3Warn.textContent = `Exceeds ${plan.maxFiles} file limit — narrow your filter.`;
      s3Warn.style.display = "block";
      s3DlBtn.disabled = true;
    } else {
      s3Warn.style.display = "none";
      s3DlBtn.disabled = plan.items.length === 0;
    }
  };

  s3SubSel.addEventListener("change", () => {
    state.subFilter = s3SubSel.value;
    void refreshS3Plan();
  });
  s3ModSel.addEventListener("change", () => {
    state.modFilter = s3ModSel.value;
    void refreshS3Plan();
  });
  s3SufSel.addEventListener("change", () => {
    state.suffixFilter = s3SufSel.value;
    void refreshS3Plan();
  });
  s3DlBtn.addEventListener("click", () => {
    if (!activeS3Plan) return;
    void runSubsetDownload(
      activeS3Plan,
      "s3",
      { bucketUrl: listing.bucketUrl, destRoot: `s3-${listing.bucketName}` },
      s3DlBtn,
      s3PostBar,
    );
  });
  void refreshS3Plan();

  for (const file of listing.files.slice(0, 150)) {
    const row = document.createElement("div");
    row.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:4px;padding:5px 7px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:4px;";
    const pathEl = document.createElement("div");
    pathEl.style.cssText = "font-family:var(--jp-code-font-family);font-size:11px;word-break:break-all;";
    pathEl.textContent = file.relPath;
    const footer = document.createElement("div");
    footer.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:6px;";
    const sizeEl = document.createElement("span");
    sizeEl.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
    sizeEl.textContent = formatBytes(file.size);
    const btns = document.createElement("div");
    btns.style.cssText = "display:flex;gap:4px;";
    const dest = `s3-${listing.bucketName}/${file.relPath}`;

    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.textContent = "Download";
    dlBtn.style.cssText = BTN_CSS;
    dlBtn.addEventListener("click", () => {
      void runDownload(dest, file.size, false, dlBtn, (onProg, regCancel) =>
        getBridge().downloadPublicS3File(listing.bucketUrl, file.key, dest, onProg, regCancel));
    });
    btns.append(dlBtn);

    if (/\.nii(\.gz)?$/i.test(file.relPath)) {
      const viewBtn = document.createElement("button");
      viewBtn.type = "button";
      viewBtn.textContent = "View";
      viewBtn.style.cssText = ACTIVE_TAB_CSS;
      viewBtn.addEventListener("click", () => {
        void runDownload(dest, file.size, true, viewBtn, (onProg, regCancel) =>
          getBridge().downloadPublicS3File(listing.bucketUrl, file.key, dest, onProg, regCancel));
      });
      btns.append(viewBtn);
    }

    footer.append(sizeEl, btns);
    row.append(pathEl, footer);
    container.append(row);
  }
}

/**
 * Renders Zenodo search results inside `container`.
 */
export function renderZenodoRecords(options: {
  container: HTMLDivElement;
  records: readonly BridgeZenodoRecord[];
  onOpenRecord: (recordId: string) => void;
}): void {
  const { container, records, onOpenRecord } = options;
  container.replaceChildren();
  if (!records.length) {
    const empty = document.createElement("div");
    empty.style.color = "var(--jp-ui-font-color2)";
    empty.textContent = "No matching public Zenodo records found.";
    container.append(empty);
    return;
  }
  for (const rec of records) {
    const card = document.createElement("div");
    card.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:6px;padding:8px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:4px;";
    const topRow = document.createElement("div");
    topRow.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:6px;";
    const idEl = document.createElement("strong");
    idEl.textContent = `zenodo:${rec.id}`;
    const meta = document.createElement("span");
    meta.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
    meta.textContent = `${rec.fileCount} file(s) · ${formatBytes(rec.totalBytes)}`;
    topRow.append(idEl, meta);

    const titleEl = document.createElement("div");
    titleEl.style.cssText = "font-size:11px;font-weight:600;line-height:1.35;";
    titleEl.textContent = rec.title;

    const descEl = document.createElement("div");
    descEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);line-height:1.3;";
    descEl.textContent = rec.description;

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.textContent = "Browse Files";
    openBtn.style.cssText = `${BTN_CSS}align-self:flex-start;margin-top:2px;`;
    openBtn.addEventListener("click", () => onOpenRecord(rec.id));

    card.append(topRow, titleEl, descEl, openBtn);
    container.append(card);
  }
}

/**
 * Renders files within a selected Zenodo record inside `container`.
 */
export function renderZenodoFiles(options: {
  container: HTMLDivElement;
  listing: BridgeZenodoListing | undefined;
  onBack: () => void;
  runDownload: RunDownloadFn;
}): void {
  const { container, listing, onBack, runDownload } = options;
  container.replaceChildren();
  if (!listing) return;

  const backRow = document.createElement("div");
  backRow.style.cssText = "display:flex;align-items:center;gap:6px;";
  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.textContent = "← Records";
  backBtn.style.cssText = BTN_CSS;
  backBtn.addEventListener("click", onBack);
  const head = document.createElement("strong");
  head.style.cssText = "font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
  head.textContent = `zenodo:${listing.id} · ${listing.title}`;
  backRow.append(backBtn, head);
  container.append(backRow);

  if (!listing.files.length) {
    const empty = document.createElement("div");
    empty.style.color = "var(--jp-ui-font-color2)";
    empty.textContent = "This Zenodo record has no publicly downloadable files.";
    container.append(empty);
    return;
  }

  for (const file of listing.files.slice(0, 150)) {
    const row = document.createElement("div");
    row.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:4px;padding:5px 7px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:4px;";
    const nameEl = document.createElement("div");
    nameEl.style.cssText = "font-family:var(--jp-code-font-family);font-size:11px;word-break:break-all;";
    nameEl.textContent = file.key;
    const footer = document.createElement("div");
    footer.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:6px;";
    const sizeEl = document.createElement("span");
    sizeEl.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
    sizeEl.textContent = formatBytes(file.size);
    const btns = document.createElement("div");
    btns.style.cssText = "display:flex;gap:4px;";
    const dest = `zenodo-${listing.id}/${file.key}`;

    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.textContent = "Download";
    dlBtn.style.cssText = BTN_CSS;
    dlBtn.addEventListener("click", () => {
      void runDownload(dest, file.size, false, dlBtn, (onProg, regCancel) =>
        getBridge().downloadZenodoFile(listing.id, file.key, file.downloadUrl, onProg, regCancel));
    });
    btns.append(dlBtn);

    if (/\.nii(\.gz)?$/i.test(file.key)) {
      const viewBtn = document.createElement("button");
      viewBtn.type = "button";
      viewBtn.textContent = "View";
      viewBtn.style.cssText = ACTIVE_TAB_CSS;
      viewBtn.addEventListener("click", () => {
        void runDownload(dest, file.size, true, viewBtn, (onProg, regCancel) =>
          getBridge().downloadZenodoFile(listing.id, file.key, file.downloadUrl, onProg, regCancel));
      });
      btns.append(viewBtn);
    }

    footer.append(sizeEl, btns);
    row.append(nameEl, footer);
    container.append(row);
  }
}
