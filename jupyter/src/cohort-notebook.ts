/**
 * Pure generator for a self-contained, offline Pyodide-compatible BIDS Cohort & Group Analysis notebook.
 *
 * Security & parity invariants:
 * - Untrusted strings (root, TSV path, metric/group column names) are NEVER interpolated into
 *   Python syntax; all configuration is passed via `CFG = json.loads(...)`.
 * - Reads `group_summary.tsv` written by the Cohort Summary Workbench, unescapes `spreadsheet-v1`
 *   text fields cleanly, filters `included == '1'`, computes explicit `ddof=0` population SD and
 *   numpy-linear quartiles matching `cohort-engine.ts`, and optionally runs two-group Welch t-test
 *   and Mann-Whitney U via SciPy.
 */

export interface CohortNotebookConfig {
  root: string;
  summaryTsvPath: string;
  metricColumn?: string;
  groupColumn?: string;
}

function makeCellId(prefix: string, idx: number): string {
  return `${prefix}-${idx}-${Math.random().toString(36).slice(2, 8)}`;
}

export function buildCohortAnalysisNotebook(rawConfig: CohortNotebookConfig): {
  nbformat: number;
  nbformat_minor: number;
  metadata: Record<string, unknown>;
  cells: object[];
} {
  const cfg = {
    root: rawConfig.root.replace(/^\/+/, ""),
    summaryTsvPath: `/data/${rawConfig.summaryTsvPath.replace(/^\/+/, "")}`,
    metricColumn: rawConfig.metricColumn || "mean",
    groupColumn: rawConfig.groupColumn || "",
  };
  const safeJsonLiteral = JSON.stringify(JSON.stringify(cfg));

  const loadCode = [
    "import csv, json, os, re\n",
    "import numpy as np\n",
    "from scipy import stats\n",
    "import matplotlib.pyplot as plt\n\n",
    `CFG = json.loads(${safeJsonLiteral})\n`,
    "print('Cohort summary TSV:', CFG['summaryTsvPath'])\n\n",
    "def unescape_tsv_field(s):\n",
    "    out, i, n = [], 0, len(s)\n",
    "    while i < n:\n",
    "        if s[i] == '\\\\' and i + 1 < n:\n",
    "            nxt = s[i + 1]\n",
    "            if nxt == 't': out.append('\\t'); i += 2; continue\n",
    "            if nxt == 'r': out.append('\\r'); i += 2; continue\n",
    "            if nxt == 'n': out.append('\\n'); i += 2; continue\n",
    "            if nxt == '\\\\': out.append('\\\\'); i += 2; continue\n",
    "        out.append(s[i]); i += 1\n",
    "    return ''.join(out)\n\n",
    "def unescape_spreadsheet_field(s):\n",
    "    raw = s[1:] if re.match(r\"^'+[=+\\-@]\", s) else s\n",
    "    return unescape_tsv_field(raw)\n\n",
    "def to_float(s):\n",
    "    if s is None: return np.nan\n",
    "    t = s.strip()\n",
    "    if not t or t.lower() == 'n/a': return np.nan\n",
    "    try: return float(t)\n",
    "    except ValueError: return np.nan\n\n",
    "def resolve_workspace_path(p):\n",
    "    if not p: return p\n",
    "    if os.path.exists(p): return p\n",
    "    rel = p[6:] if p.startswith('/data/') else p.lstrip('/')\n",
    "    for base in ('/drive', '/data', '.'):\n",
    "        cand = os.path.join(base, rel)\n",
    "        if os.path.exists(cand): return cand\n",
    "    return p\n\n",
    "rows = []\n",
    "tsv_path = resolve_workspace_path(CFG['summaryTsvPath'])\n",
    "with open(tsv_path, 'r', encoding='utf-8-sig', errors='replace') as f:\n",
    "    lines = [ln.rstrip('\\r\\n') for ln in f if ln.strip()]\n",
    "headers = lines[0].split('\\t')\n",
    "for ln in lines[1:]:\n",
    "    cols = ln.split('\\t')\n",
    "    rec = {headers[i]: (cols[i] if i < len(cols) else '') for i in range(len(headers))}\n",
    "    is_ss = rec.get('tsv_format') == 'spreadsheet-v1'\n",
    "    for k in ('participant_id', 'session_id', 'scan_path', 'mask_path', 'roi_name', 'qc_note', 'dvars_spike_frames', 'motion_warnings', 'dwi_shells', 'dwi_warnings', 'eeg_trial_types', 'eeg_warnings'):\n",
    "        if k in rec:\n",
    "            rec[k] = unescape_spreadsheet_field(rec[k]) if is_ss else unescape_tsv_field(rec[k])\n",
    "    for k in list(rec.keys()):\n",
    "        if k.startswith('p_'):\n",
    "            rec[k] = unescape_spreadsheet_field(rec[k]) if is_ss else unescape_tsv_field(rec[k])\n",
    "    for k in ('voxel_count', 'finite_count', 'volume_mm3', 'mean', 'std', 'median', 'iqr', 'min', 'max', 'frames_4d', 'mean_tsnr', 'median_tsnr', 'dvars_median', 'dvars_iqr', 'dvars_spike_count', 'mean_fd_mm', 'max_fd_mm', 'fd_over_0_5mm_pct', 'fd_spike_count', 'dwi_b0_count', 'eeg_channels', 'eeg_bad_channels', 'eeg_sample_rate_hz', 'eeg_recorded_duration_s', 'eeg_total_span_s', 'eeg_events', 'eeg_bad_segments', 'eeg_bad_segment_s'):\n",
    "        if k in rec:\n",
    "            rec[k] = to_float(rec[k])\n",
    "    rec['included'] = rec.get('included', '0').strip() == '1'\n",
    "    rows.append(rec)\n\n",
    "included = [r for r in rows if r['included']]\n",
    "excluded = [r for r in rows if not r['included']]\n",
    "uniq_scans = len({r.get('scan_path', '') for r in rows if r.get('scan_path')})\n",
    "if uniq_scans > 0 and uniq_scans != len(rows):\n",
    "    print(f'Total scans: {uniq_scans} | Rows: {len(rows)} | Included rows: {len(included)} | Excluded rows: {len(excluded)}')\n",
    "else:\n",
    "    print(f'Total scans: {len(rows)} | Included: {len(included)} | Excluded: {len(excluded)}')\n",
    "if excluded:\n",
    "    reasons = {}\n",
    "    for r in excluded:\n",
    "        reasons[r.get('excluded_reason', 'unknown')] = reasons.get(r.get('excluded_reason', 'unknown'), 0) + 1\n",
    "    print('Exclusion breakdown:', reasons)\n",
  ];

  const statsCode = [
    "# Group Summary Statistics (ddof=0 population SD & numpy-linear quantiles) & Plot\n",
    "metric = CFG.get('metricColumn') or 'mean'\n",
    "vals = np.array([r.get(metric, np.nan) for r in included], dtype=np.float64)\n",
    "vals = vals[np.isfinite(vals)]\n",
    "roi_keys = sorted({r.get('roi_label', '').strip() for r in included if r.get('roi_label', '').strip() and r.get('roi_label', '').strip().lower() != 'n/a'}, key=lambda x: int(x) if x.isdigit() else x)\n",
    "if len(roi_keys) > 1:\n",
    "    print(f'Multi-label parcellation detected ({len(roi_keys)} ROI labels) — summarizing per ROI without pooling:')\n",
    "    for rk in roi_keys:\n",
    "        sub = [r for r in included if r.get('roi_label', '').strip() == rk]\n",
    "        rname = next((r.get('roi_name', '') for r in sub if r.get('roi_name', '') and r.get('roi_name', '').lower() != 'n/a'), '')\n",
    "        rvals = np.array([r.get(metric, np.nan) for r in sub], dtype=np.float64)\n",
    "        rvals = rvals[np.isfinite(rvals)]\n",
    "        if len(rvals) == 0:\n",
    "            continue\n",
    "        rq25, rmed, rq75 = np.percentile(rvals, [25, 50, 75])\n",
    "        tag = f'ROI {rk}' + (f' ({rname})' if rname else '')\n",
    "        print(f'  {tag} (n={len(rvals)}): mean={np.mean(rvals):.4f}, std(ddof=0)={np.std(rvals, ddof=0):.4f}, median={rmed:.4f}, IQR={rq75 - rq25:.4f}')\n",
    "    fig, ax = plt.subplots(figsize=(7, 4))\n",
    "    means = [float(np.mean([r.get(metric, np.nan) for r in included if r.get('roi_label', '').strip() == rk and np.isfinite(r.get(metric, np.nan))])) for rk in roi_keys]\n",
    "    ax.bar(roi_keys, means)\n",
    "    ax.set_xlabel('ROI Label')\n",
    "    ax.set_ylabel(metric)\n",
    "    ax.set_title(f'Per-ROI {metric} across {len(roi_keys)} labels')\n",
    "    plt.tight_layout()\n",
    "    plt.show()\n",
    "elif len(vals) == 0:\n",
    "    print(f'No finite included values for metric {metric!r}.')\n",
    "else:\n",
    "    q25, med, q75 = np.percentile(vals, [25, 50, 75])\n",
    "    print(f'Metric {metric} (n={len(vals)}): mean={np.mean(vals):.4f}, std(ddof=0)={np.std(vals, ddof=0):.4f}, median={med:.4f}, IQR={q75 - q25:.4f}')\n",
    "    # Auto-detect or use configured grouping column (p_*)\n",
    "    gcol = CFG.get('groupColumn') or ''\n",
    "    if not gcol:\n",
    "        for cand in [h for h in headers if h.startswith('p_')]:\n",
    "            uniq = sorted({r.get(cand, '') for r in included if r.get(cand, '') and r.get(cand, '').lower() != 'n/a'})\n",
    "            if 2 <= len(uniq) <= 6:\n",
    "                gcol = cand\n",
    "                break\n",
    "    fig, ax = plt.subplots(figsize=(7, 4))\n",
    "    if gcol:\n",
    "        groups = {}\n",
    "        for r in included:\n",
    "            v = r.get(metric, np.nan)\n",
    "            g = (r.get(gcol) or 'missing').strip()\n",
    "            if np.isfinite(v):\n",
    "                groups.setdefault(g, []).append(v)\n",
    "        names = sorted(groups.keys())\n",
    "        data = [np.array(groups[k], dtype=np.float64) for k in names]\n",
    "        ax.boxplot(data, showmeans=True)\n",
    "        ax.set_xticks(range(1, len(names) + 1))\n",
    "        ax.set_xticklabels(names)\n",
    "        for idx, arr in enumerate(data, start=1):\n",
    "            ax.scatter(np.full(len(arr), idx), arr, alpha=0.8, zorder=3)\n",
    "        ax.set_title(f'{metric} by {gcol.removeprefix(\"p_\")} (n={len(vals)})')\n",
    "        if len(names) == 2 and len(data[0]) >= 2 and len(data[1]) >= 2:\n",
    "            t_stat, p_val = stats.ttest_ind(data[0], data[1], equal_var=False)\n",
    "            u_stat, u_p = stats.mannwhitneyu(data[0], data[1], alternative='two-sided')\n",
    "            print(f'Group comparison ({names[0]} vs {names[1]}): Welch t={t_stat:.3f} (p={p_val:.4g}), Mann-Whitney U={u_stat:.1f} (p={u_p:.4g})')\n",
    "    else:\n",
    "        ax.hist(vals, bins=min(12, max(3, len(vals))), edgecolor='black', alpha=0.75)\n",
    "        ax.set_xlabel(metric)\n",
    "        ax.set_title(f'Cohort {metric} distribution (n={len(vals)})')\n",
    "    ax.set_ylabel(metric if gcol else 'Count')\n",
    "    plt.tight_layout()\n",
    "    plt.show()\n",
  ];

  return {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: {
        name: "python",
        display_name: "Python (Pyodide)",
        language: "python",
      },
      language_info: { name: "python" },
    },
    cells: [
      {
        id: makeCellId("md", 0),
        cell_type: "markdown",
        metadata: {},
        source: [
          "# BIDS Cohort & ROI Group Summary\n\n",
          "Generated from the **Neurodesk BIDS Cohort & ROI Summary Workbench** (runs offline in Pyodide with NumPy, SciPy, and Matplotlib).\n",
        ],
      },
      {
        id: makeCellId("code", 1),
        cell_type: "code",
        execution_count: null,
        metadata: {},
        outputs: [],
        source: loadCode,
      },
      {
        id: makeCellId("code", 2),
        cell_type: "code",
        execution_count: null,
        metadata: {},
        outputs: [],
        source: statsCode,
      },
    ],
  };
}
