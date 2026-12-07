/**
 * Pure generator for a self-contained, offline Pyodide-compatible EEG analysis notebook.
 *
 * Security & correctness invariants:
 * - Untrusted strings (recording path, channel labels, events path, montage) are NEVER
 *   interpolated into Python syntax; all configuration is passed via `json.loads(...)`.
 * - Montage derivations (raw, bipolar/adjacent subtraction, CAR) are explicitly serialized
 *   and applied BEFORE filtering and Welch PSD so plots are never mislabeled.
 * - Both EDF/BDF and BrainVision readers perform bounded window reads (seeking directly to
 *   the requested sample slice without loading the full recording into Pyodide memory).
 */

export interface EegNotebookDerivation {
  label: string;
  kind: "raw" | "bipolar" | "car";
  primary: string;
  secondary?: string;
}

export interface EegNotebookErpConfig {
  channel?: string;
  trialType?: string;
  preSec?: number;
  postSec?: number;
  rejectPeakToPeakUv?: number;
  markerSource?: "both" | "file" | "bids";
  fileEvents?: { onsetSec: number; label: string }[];
}

export interface EegNotebookConfig {
  recordingPath: string;
  format: string;
  montage: string;
  startSec: number;
  windowSec: number;
  highPassHz: number;
  lowPassHz: number;
  notchHz: number;
  demean: boolean;
  channels: string[];
  derivations?: EegNotebookDerivation[];
  carPool?: string[];
  psdChannel?: string;
  eventsTsvPath?: string;
  erp?: EegNotebookErpConfig;
}

function makeCellId(prefix: string, idx: number): string {
  return `${prefix}-${idx}-${Math.random().toString(36).slice(2, 8)}`;
}

export function buildEegAnalysisNotebook(rawConfig: EegNotebookConfig): {
  nbformat: number;
  nbformat_minor: number;
  metadata: Record<string, unknown>;
  cells: object[];
} {
  const rawDerivs: EegNotebookDerivation[] =
    rawConfig.derivations && rawConfig.derivations.length > 0
      ? rawConfig.derivations
      : rawConfig.channels.map((label) => ({
          label,
          kind: "raw",
          primary: label,
        }));
  // Cap plotted derivations to 16 while ALWAYS preserving an off-page selected PSD channel.
  let derivations: EegNotebookDerivation[];
  if (rawDerivs.length > 16) {
    const psdIdx = rawConfig.psdChannel ? rawDerivs.findIndex((d) => d.label === rawConfig.psdChannel) : -1;
    derivations =
      psdIdx >= 16
        ? [...rawDerivs.slice(0, 15), rawDerivs[psdIdx]]
        : rawDerivs.slice(0, 16);
  } else {
    derivations = rawDerivs;
  }

  const cfg: EegNotebookConfig = {
    recordingPath: `/data/${rawConfig.recordingPath.replace(/^\/+/, "")}`,
    format: rawConfig.format,
    montage: rawConfig.montage,
    startSec: Number.isFinite(rawConfig.startSec) ? Math.max(0, rawConfig.startSec) : 0,
    windowSec: Number.isFinite(rawConfig.windowSec) ? Math.max(1, rawConfig.windowSec) : 10,
    highPassHz: Number.isFinite(rawConfig.highPassHz) ? Math.max(0, rawConfig.highPassHz) : 0,
    lowPassHz: Number.isFinite(rawConfig.lowPassHz) ? Math.max(0, rawConfig.lowPassHz) : 0,
    notchHz: Number.isFinite(rawConfig.notchHz) ? Math.max(0, rawConfig.notchHz) : 0,
    demean: Boolean(rawConfig.demean),
    channels: derivations.map((d) => d.label),
    derivations,
    carPool: rawConfig.carPool,
    psdChannel: rawConfig.psdChannel,
    eventsTsvPath: rawConfig.eventsTsvPath
      ? `/data/${rawConfig.eventsTsvPath.replace(/^\/+/, "")}`
      : undefined,
    erp: rawConfig.erp
      ? {
          channel: rawConfig.erp.channel ?? rawConfig.psdChannel,
          trialType: rawConfig.erp.trialType ?? "",
          preSec: Number.isFinite(rawConfig.erp.preSec) && (rawConfig.erp.preSec ?? 0) >= 0 ? (rawConfig.erp.preSec ?? 0.2) : 0.2,
          postSec: Number.isFinite(rawConfig.erp.postSec) && (rawConfig.erp.postSec ?? 0) > 0 ? (rawConfig.erp.postSec ?? 0.8) : 0.8,
          rejectPeakToPeakUv: Number.isFinite(rawConfig.erp.rejectPeakToPeakUv)
            ? Math.max(0, rawConfig.erp.rejectPeakToPeakUv ?? 150)
            : 150,
          markerSource: rawConfig.erp.markerSource ?? "both",
          fileEvents: Array.isArray(rawConfig.erp.fileEvents)
            ? rawConfig.erp.fileEvents
                .filter((e) => Number.isFinite(e.onsetSec))
                .slice(0, 5000)
                .map((e) => ({ onsetSec: e.onsetSec, label: String(e.label ?? "event") }))
            : undefined,
        }
      : undefined,
  };

  // Double-stringify so the emitted Python code contains a safe JSON string literal
  // decoded via `json.loads(...)`, eliminating any Python syntax injection vector.
  const safeJsonLiteral = JSON.stringify(JSON.stringify(cfg));

  const loaderCode = [
    "import json, os\n",
    "import numpy as np\n",
    "from scipy import signal\n",
    "import matplotlib.pyplot as plt\n\n",
    `CFG = json.loads(${safeJsonLiteral})\n`,
    "print('Recording:', CFG['recordingPath'], '| Montage:', CFG['montage'], '| Window:', CFG['startSec'], 'to', CFG['startSec'] + CFG['windowSec'], 's')\n\n",
    "def voltage_scale_to_uv(unit):\n",
    "    u = (unit or '').strip().lower().replace('\\u03bc', '\\u00b5')\n",
    "    if not u or u in ('uv', '\\u00b5v', 'microvolt', 'microvolts'): return 1.0\n",
    "    if u in ('mv', 'millivolt', 'millivolts'): return 1e3\n",
    "    if u in ('v', 'volt', 'volts'): return 1e6\n",
    "    if u in ('nv', 'nanovolt', 'nanovolts'): return 1e-3\n",
    "    return 1.0\n\n",
    "def read_edf_bdf(path, start_sec, window_sec, needed_labels=None):\n",
    "    with open(path, 'rb') as f:\n",
    "        hdr = f.read(256)\n",
    "        is_bdf = hdr[0] == 255 and hdr[1:8] == b'BIOSEMI'\n",
    "        hdr_bytes = int(hdr[184:192].decode('ascii', 'ignore').strip())\n",
    "        n_records = int(hdr[236:244].decode('ascii', 'ignore').strip())\n",
    "        rec_dur = float(hdr[244:252].decode('ascii', 'ignore').strip())\n",
    "        n_sig = int(hdr[252:256].decode('ascii', 'ignore').strip())\n",
    "        sig_hdr = f.read(hdr_bytes - 256)\n",
    "        def field(off, width):\n",
    "            return [sig_hdr[off + i*width : off + (i+1)*width].decode('latin1').strip() for i in range(n_sig)]\n",
    "        pos = 0\n",
    "        labels = field(pos, 16); pos += 16 * n_sig\n",
    "        pos += 80 * n_sig\n",
    "        phys_dim = field(pos, 8); pos += 8 * n_sig\n",
    "        phys_min = [float(x) for x in field(pos, 8)]; pos += 8 * n_sig\n",
    "        phys_max = [float(x) for x in field(pos, 8)]; pos += 8 * n_sig\n",
    "        dig_min = [float(x) for x in field(pos, 8)]; pos += 8 * n_sig\n",
    "        dig_max = [float(x) for x in field(pos, 8)]; pos += 8 * n_sig\n",
    "        pos += 80 * n_sig\n",
    "        n_samp = [int(x) for x in field(pos, 8)]\n",
    "        bps = 3 if is_bdf else 2\n",
    "        rec_bytes = sum(n_samp) * bps\n",
    "        if n_records <= 0:\n",
    "            n_records = max(1, (os.path.getsize(path) - hdr_bytes) // max(1, rec_bytes))\n",
    "        first_rec = max(0, int(start_sec // rec_dur)) if rec_dur > 0 else 0\n",
    "        last_rec = min(n_records, int(np.ceil((start_sec + window_sec) / rec_dur))) if rec_dur > 0 else n_records\n",
    "        f.seek(hdr_bytes + first_rec * rec_bytes)\n",
    "        raw = f.read(max(0, last_rec - first_rec) * rec_bytes)\n",
    "    n_read = len(raw) // max(1, rec_bytes)\n",
    "    traces, sfreqs = {}, {}\n",
    "    offsets = np.cumsum([0] + [ns * bps for ns in n_samp])\n",
    "    for i, lbl in enumerate(labels):\n",
    "        if 'annotation' in lbl.lower():\n",
    "            continue\n",
    "        if needed_labels is not None and lbl not in needed_labels:\n",
    "            continue\n",
    "        ns = n_samp[i]\n",
    "        arr = np.empty(n_read * ns, dtype=np.float64)\n",
    "        gain = (phys_max[i] - phys_min[i]) / max(1e-12, (dig_max[i] - dig_min[i]))\n",
    "        scale = voltage_scale_to_uv(phys_dim[i])\n",
    "        for r in range(n_read):\n",
    "            chunk = raw[r * rec_bytes + offsets[i] : r * rec_bytes + offsets[i] + ns * bps]\n",
    "            if is_bdf:\n",
    "                b = np.frombuffer(chunk, dtype=np.uint8).reshape(ns, 3)\n",
    "                v = b[:, 0].astype(np.int32) | (b[:, 1].astype(np.int32) << 8) | (b[:, 2].astype(np.int32) << 16)\n",
    "                v = np.where(v >= 0x800000, v - 0x1000000, v)\n",
    "            else:\n",
    "                v = np.frombuffer(chunk, dtype='<i2').astype(np.float64)\n",
    "            arr[r * ns : (r + 1) * ns] = ((v - dig_min[i]) * gain + phys_min[i]) * scale\n",
    "        sf = ns / rec_dur if rec_dur > 0 else float(ns)\n",
    "        trim0 = max(0, int(round((start_sec - first_rec * rec_dur) * sf)))\n",
    "        trim1 = trim0 + int(round(window_sec * sf))\n",
    "        traces[lbl] = arr[trim0:trim1]\n",
    "        sfreqs[lbl] = sf\n",
    "    return traces, sfreqs\n\n",
    "def read_brainvision(vhdr_path, start_sec, window_sec, needed_labels=None):\n",
    "    section = ''\n",
    "    common, binary, ch_info = {}, {}, []\n",
    "    with open(vhdr_path, 'r', encoding='utf-8', errors='replace') as f:\n",
    "        for raw_line in f:\n",
    "            line = raw_line.strip()\n",
    "            if not line or line.startswith(';'):\n",
    "                continue\n",
    "            if line.startswith('[') and line.endswith(']'):\n",
    "                section = line[1:-1].lower()\n",
    "                continue\n",
    "            if '=' in line:\n",
    "                k, v = line.split('=', 1)\n",
    "                k, v = k.strip(), v.strip()\n",
    "                if section == 'common infos': common[k] = v\n",
    "                elif section == 'binary infos': binary[k] = v\n",
    "                elif section == 'channel infos':\n",
    "                    parts = v.split(',')\n",
    "                    res = float(parts[2]) if len(parts) > 2 and parts[2] else 1.0\n",
    "                    unit = parts[3].strip() if len(parts) > 3 and parts[3].strip() else '\\u00b5V'\n",
    "                    ch_info.append((parts[0], res, unit))\n",
    "    sf = 1e6 / float(common.get('SamplingInterval', '4000'))\n",
    "    n_ch = int(common.get('NumberOfChannels', len(ch_info)))\n",
    "    data_file = os.path.join(os.path.dirname(vhdr_path), common['DataFile'])\n",
    "    fmt = binary.get('BinaryFormat', 'IEEE_FLOAT_32').upper()\n",
    "    dt = np.dtype({'IEEE_FLOAT_32': '<f4', 'INT_16': '<i2', 'INT_32': '<i4'}[fmt])\n",
    "    item_bytes = dt.itemsize\n",
    "    total_bytes = os.path.getsize(data_file)\n",
    "    n_pts = total_bytes // max(1, n_ch * item_bytes)\n",
    "    s0 = max(0, min(n_pts, int(round(start_sec * sf))))\n",
    "    s1 = max(s0, min(n_pts, s0 + int(round(window_sec * sf))))\n",
    "    n_win = s1 - s0\n",
    "    orient = common.get('DataOrientation', 'MULTIPLEXED').upper()\n",
    "    traces, sfreqs = {}, {}\n",
    "    with open(data_file, 'rb') as df:\n",
    "        if orient == 'MULTIPLEXED':\n",
    "            df.seek(s0 * n_ch * item_bytes)\n",
    "            buf = df.read(n_win * n_ch * item_bytes)\n",
    "            got_pts = len(buf) // max(1, n_ch * item_bytes)\n",
    "            mat = np.frombuffer(buf[:got_pts * n_ch * item_bytes], dtype=dt).reshape(got_pts, n_ch)\n",
    "            for idx, (lbl, res, unit) in enumerate(ch_info[:n_ch]):\n",
    "                if needed_labels is not None and lbl not in needed_labels:\n",
    "                    continue\n",
    "                traces[lbl] = mat[:, idx].astype(np.float64) * res * voltage_scale_to_uv(unit)\n",
    "                sfreqs[lbl] = sf\n",
    "        else:\n",
    "            for idx, (lbl, res, unit) in enumerate(ch_info[:n_ch]):\n",
    "                if needed_labels is not None and lbl not in needed_labels:\n",
    "                    continue\n",
    "                df.seek((idx * n_pts + s0) * item_bytes)\n",
    "                buf = df.read(n_win * item_bytes)\n",
    "                got_pts = len(buf) // item_bytes\n",
    "                traces[lbl] = np.frombuffer(buf[:got_pts * item_bytes], dtype=dt).astype(np.float64) * res * voltage_scale_to_uv(unit)\n",
    "                sfreqs[lbl] = sf\n",
    "    return traces, sfreqs\n\n",
    "needed_raw = set()\n",
    "for d in CFG.get('derivations', []):\n",
    "    if d.get('primary'): needed_raw.add(d['primary'])\n",
    "    if d.get('secondary'): needed_raw.add(d['secondary'])\n",
    "for c in CFG.get('carPool') or []:\n",
    "    needed_raw.add(c)\n",
    "needed_arg = needed_raw if needed_raw else None\n\n",
    "def resolve_workspace_path(p):\n",
    "    if not p: return p\n",
    "    if os.path.exists(p): return p\n",
    "    rel = p[6:] if p.startswith('/data/') else p.lstrip('/')\n",
    "    for base in ('/drive', '/data', '.'):\n",
    "        cand = os.path.join(base, rel)\n",
    "        if os.path.exists(cand): return cand\n",
    "    return p\n\n",
    "rec = resolve_workspace_path(CFG['recordingPath'])\n",
    "def apply_derivations(raw_traces, raw_sfreqs):\n",
    "    derived_traces, sfreqs = {}, {}\n",
    "    car_pool_names = CFG.get('carPool') or []\n",
    "    car_mean = None\n",
    "    car_sf = None\n",
    "    if len(car_pool_names) >= 2:\n",
    "        present = [c for c in car_pool_names if c in raw_traces]\n",
    "        if len(present) >= 2:\n",
    "            ref_sf = raw_sfreqs[present[0]]\n",
    "            ref_len = len(raw_traces[present[0]])\n",
    "            aligned = [raw_traces[c] for c in present if abs(raw_sfreqs[c] - ref_sf) < 1e-3 and len(raw_traces[c]) == ref_len]\n",
    "            if len(aligned) >= 2:\n",
    "                car_mean = np.mean(np.vstack(aligned), axis=0)\n",
    "                car_sf = ref_sf\n",
    "    for d in CFG.get('derivations', []):\n",
    "        lbl = d['label']\n",
    "        kind = d.get('kind', 'raw')\n",
    "        p_ch = d.get('primary')\n",
    "        s_ch = d.get('secondary')\n",
    "        if p_ch not in raw_traces:\n",
    "            continue\n",
    "        x = raw_traces[p_ch]\n",
    "        sf = raw_sfreqs[p_ch]\n",
    "        if kind == 'bipolar':\n",
    "            if s_ch not in raw_traces or len(raw_traces[s_ch]) != len(x):\n",
    "                continue\n",
    "            derived_traces[lbl] = x - raw_traces[s_ch]\n",
    "        elif kind == 'car' and car_mean is not None and abs(sf - car_sf) < 1e-3 and len(x) == len(car_mean):\n",
    "            derived_traces[lbl] = x - car_mean\n",
    "        else:\n",
    "            derived_traces[lbl] = x.copy()\n",
    "        sfreqs[lbl] = sf\n",
    "    return derived_traces, sfreqs\n\n",
    "def read_window_raw(start_sec, window_sec):\n",
    "    if rec.lower().endswith('.vhdr'):\n",
    "        return read_brainvision(rec, start_sec, window_sec, needed_arg)\n",
    "    return read_edf_bdf(rec, start_sec, window_sec, needed_arg)\n\n",
    "raw_traces, raw_sfreqs = read_window_raw(CFG['startSec'], CFG['windowSec'])\n\n",
    "# Apply the exact viewer montage derivations BEFORE filtering and Welch PSD.\n",
    "derived_traces, sfreqs = apply_derivations(raw_traces, raw_sfreqs)\n\n",
    "if not derived_traces:\n",
    "    raise RuntimeError('No requested montage derivations matched channels in ' + rec)\n\n",
    "def filter_trace(x, sf):\n",
    "    y = np.asarray(x, dtype=np.float64).copy()\n",
    "    if len(y) < 16 or sf <= 0:\n",
    "        return y\n",
    "    if CFG['demean']:\n",
    "        y -= np.mean(y)\n",
    "    nyq = 0.5 * sf\n",
    "    hp = CFG['highPassHz']\n",
    "    lp = CFG['lowPassHz']\n",
    "    if hp > 0 and hp < nyq * 0.95:\n",
    "        sos = signal.butter(2, hp / nyq, btype='highpass', output='sos')\n",
    "        y = signal.sosfiltfilt(sos, y)\n",
    "    if lp > 0 and lp < nyq * 0.95:\n",
    "        sos = signal.butter(2, lp / nyq, btype='lowpass', output='sos')\n",
    "        y = signal.sosfiltfilt(sos, y)\n",
    "    notch = CFG['notchHz']\n",
    "    if notch > 0 and notch < nyq * 0.95:\n",
    "        b, a = signal.iirnotch(notch / nyq, Q=30.0)\n",
    "        y = signal.filtfilt(b, a, y)\n",
    "    return y\n\n",
    "selected_labels = list(derived_traces.keys())\n",
    "filtered = {ch: filter_trace(derived_traces[ch], sfreqs[ch]) for ch in selected_labels}\n",
    "print(f'Loaded {len(filtered)} derived channel(s) ({CFG[\"montage\"]}):', selected_labels)\n",
  ];

  const plotAndPsdCode = [
    "# 1. Plot filtered EEG traces (+ optional BIDS *_events.tsv markers)\n",
    "events = []\n",
    "ev_path = resolve_workspace_path(CFG.get('eventsTsvPath'))\n",
    "if ev_path and os.path.exists(ev_path):\n",
    "    with open(ev_path, 'r', encoding='utf-8-sig', errors='replace') as f:\n",
    "        lines = [ln.rstrip('\\r\\n').split('\\t') for ln in f if ln.strip()]\n",
    "    if len(lines) > 1:\n",
    "        hdr_lc = [c.strip().lower() for c in lines[0]]\n",
    "        if 'onset' in hdr_lc:\n",
    "            i_on = hdr_lc.index('onset')\n",
    "            i_lbl = next((hdr_lc.index(k) for k in ('trial_type', 'value', 'event_type', 'description') if k in hdr_lc), -1)\n",
    "            for row in lines[1:]:\n",
    "                try:\n",
    "                    t = float(row[i_on])\n",
    "                except (ValueError, IndexError):\n",
    "                    continue\n",
    "                if not np.isfinite(t) or t < 0:\n",
    "                    continue\n",
    "                raw_lbl = row[i_lbl].strip() if i_lbl >= 0 and i_lbl < len(row) else ''\n",
    "                lbl = raw_lbl if raw_lbl and raw_lbl.lower() != 'n/a' else 'event'\n",
    "                if CFG['startSec'] <= t <= CFG['startSec'] + CFG['windowSec']:\n",
    "                    events.append((t, lbl))\n\n",
    "fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(10, 6), gridspec_kw={'height_ratios': [2, 1]})\n",
    "spacing = 100.0\n",
    "for idx, ch in enumerate(selected_labels):\n",
    "    y = filtered[ch]\n",
    "    t = CFG['startSec'] + np.arange(len(y)) / max(1e-6, sfreqs[ch])\n",
    "    ax1.plot(t, y - idx * spacing, lw=0.8, label=ch)\n",
    "for onset, label in events:\n",
    "    ax1.axvline(onset, color='tab:orange', ls='--', lw=0.9, alpha=0.8)\n",
    "ax1.set_yticks([-i * spacing for i in range(len(selected_labels))])\n",
    "ax1.set_yticklabels(selected_labels)\n",
    "ax1.set_xlabel('Time (s)')\n",
    "ax1.set_title(f\"Filtered EEG ({CFG['montage']} montage)\")\n\n",
    "# 2. Welch Power Spectral Density & Canonical Band Power\n",
    "psd_ch = CFG.get('psdChannel') if CFG.get('psdChannel') in filtered else selected_labels[0]\n",
    "sf = sfreqs[psd_ch]\n",
    "nperseg = min(len(filtered[psd_ch]), max(64, int(sf * 2)))\n",
    "freqs, pxx = signal.welch(filtered[psd_ch], fs=sf, nperseg=nperseg)\n",
    "ax2.semilogy(freqs, np.maximum(pxx, 1e-18))\n",
    "ax2.set_xlim(0, min(60.0, sf * 0.5))\n",
    "ax2.set_xlabel('Frequency (Hz)')\n",
    "ax2.set_ylabel('PSD (µV²/Hz)')\n",
    "ax2.set_title(f'Welch PSD — {psd_ch}')\n",
    "plt.tight_layout()\n",
    "plt.show()\n\n",
    "bands = [('Delta', 0.5, 4), ('Theta', 4, 8), ('Alpha', 8, 13), ('Beta', 13, 30), ('Gamma', 30, 45)]\n",
    "print(f'Band power (µV²) for {psd_ch}:')\n",
    "for name, f0, f1 in bands:\n",
    "    mask = (freqs >= f0) & (freqs <= f1)\n",
    "    bp = float(np.trapezoid(pxx[mask], freqs[mask])) if hasattr(np, 'trapezoid') else float(np.trapz(pxx[mask], freqs[mask]))\n",
    "    print(f'  {name:6s} ({f0:4.1f}-{f1:4.1f} Hz): {bp:.4f}')\n",
  ];

  const erpCode = [
    "# 3. Event-Locked ERP Averaging (bounded per-epoch reads, baseline correction, artifact rejection)\n",
    "erp_cfg = CFG.get('erp') or {}\n",
    "marker_source = erp_cfg.get('markerSource') or 'both'\n",
    "ev_path = resolve_workspace_path(CFG.get('eventsTsvPath'))\n",
    "file_events = erp_cfg.get('fileEvents') or []\n",
    "has_bids_ev = bool(ev_path and os.path.exists(ev_path) and marker_source in ('bids', 'both'))\n",
    "has_file_ev = bool(file_events and marker_source in ('file', 'both'))\n",
    "if has_bids_ev or has_file_ev:\n",
    "    erp_ch = erp_cfg.get('channel') if erp_cfg.get('channel') in filtered else psd_ch\n",
    "    erp_sf = sfreqs[erp_ch]\n",
    "    pre_sec = float(erp_cfg.get('preSec', 0.2))\n",
    "    post_sec = float(erp_cfg.get('postSec', 0.8))\n",
    "    reject_uv = float(erp_cfg.get('rejectPeakToPeakUv', 150.0))\n",
    "    trial_filter = (erp_cfg.get('trialType') or '').strip()\n",
    "    n_pre = int(round(pre_sec * erp_sf))\n",
    "    n_post = int(round(post_sec * erp_sf))\n",
    "    n_samp = n_pre + n_post + 1\n",
    "    # Exact match to viewer filterContextMarginSec()\n",
    "    pad_sec = 0.0\n",
    "    if CFG['highPassHz'] > 0:\n",
    "        pad_sec = min(10.0, max(1.5, 3.0 / CFG['highPassHz']))\n",
    "    elif CFG['lowPassHz'] > 0 or CFG['notchHz'] > 0:\n",
    "        pad_sec = 1.5\n",
    "    onsets = []\n",
    "    if has_bids_ev:\n",
    "        with open(ev_path, 'r', encoding='utf-8-sig', errors='replace') as f:\n",
    "            rows = [ln.rstrip('\\r\\n').split('\\t') for ln in f if ln.strip()]\n",
    "        if len(rows) > 1:\n",
    "            hdr_lc = [c.strip().lower() for c in rows[0]]\n",
    "            if 'onset' in hdr_lc:\n",
    "                i_on = hdr_lc.index('onset')\n",
    "                i_lbl = next((hdr_lc.index(k) for k in ('trial_type', 'value', 'event_type', 'description') if k in hdr_lc), -1)\n",
    "                for r in rows[1:]:\n",
    "                    try:\n",
    "                        t0 = float(r[i_on])\n",
    "                    except (ValueError, IndexError):\n",
    "                        continue\n",
    "                    if not np.isfinite(t0) or t0 < 0:\n",
    "                        continue\n",
    "                    raw_lbl = r[i_lbl].strip() if i_lbl >= 0 and i_lbl < len(r) else ''\n",
    "                    lbl = raw_lbl if raw_lbl and raw_lbl.lower() != 'n/a' else 'event'\n",
    "                    if trial_filter and lbl != trial_filter:\n",
    "                        continue\n",
    "                    onsets.append(t0)\n",
    "    if has_file_ev:\n",
    "        for ev in file_events:\n",
    "            try:\n",
    "                t0 = float(ev.get('onsetSec', -1))\n",
    "            except (TypeError, ValueError):\n",
    "                continue\n",
    "            if not np.isfinite(t0) or t0 < 0:\n",
    "                continue\n",
    "            lbl = (ev.get('label') or 'event').strip() or 'event'\n",
    "            if trial_filter and lbl != trial_filter:\n",
    "                continue\n",
    "            onsets.append(t0)\n",
    "    onsets.sort()\n",
    "    erp_sum = np.zeros(n_samp, dtype=np.float64)\n",
    "    erp_sum_sq = np.zeros(n_samp, dtype=np.float64)\n",
    "    n_acc, n_rej, n_bnd = 0, 0, 0\n",
    "    for t0 in onsets[:200]:\n",
    "        ep_start = t0 - pre_sec\n",
    "        if ep_start < 0:\n",
    "            n_bnd += 1\n",
    "            continue\n",
    "        r0 = max(0.0, ep_start - pad_sec)\n",
    "        r_dur = (t0 + post_sec + pad_sec) - r0 + (2.0 / max(1.0, erp_sf))\n",
    "        rt, rsf = read_window_raw(r0, r_dur)\n",
    "        dt, _ = apply_derivations(rt, rsf)\n",
    "        if erp_ch not in dt:\n",
    "            n_bnd += 1\n",
    "            continue\n",
    "        sig = filter_trace(dt[erp_ch], erp_sf)\n",
    "        off = int(round((ep_start - r0) * erp_sf))\n",
    "        if off < 0 or off + n_samp > len(sig):\n",
    "            n_bnd += 1\n",
    "            continue\n",
    "        ep = sig[off : off + n_samp]\n",
    "        if not np.all(np.isfinite(ep)):\n",
    "            n_bnd += 1\n",
    "            continue\n",
    "        base = float(np.mean(ep[:n_pre])) if n_pre > 0 else 0.0\n",
    "        ep = ep - base\n",
    "        if reject_uv > 0 and float(np.max(ep) - np.min(ep)) > reject_uv:\n",
    "            n_rej += 1\n",
    "            continue\n",
    "        erp_sum += ep\n",
    "        erp_sum_sq += ep * ep\n",
    "        n_acc += 1\n",
    "    if n_acc > 0:\n",
    "        times_ms = ((np.arange(n_samp) - n_pre) / erp_sf) * 1000.0\n",
    "        erp_mean = erp_sum / n_acc\n",
    "        erp_sem = np.sqrt(np.maximum(0.0, erp_sum_sq / n_acc - erp_mean ** 2) / n_acc) if n_acc > 1 else np.zeros(n_samp)\n",
    "        post_idx = n_pre + int(np.argmax(np.abs(erp_mean[n_pre:])))\n",
    "        print(f'ERP ({erp_ch}, trial={trial_filter or \"all\"}): {n_acc} accepted, {n_rej} rejected, {n_bnd} boundary | peak={erp_mean[post_idx]:.2f} µV at {times_ms[post_idx]:.1f} ms')\n",
    "        fig, ax = plt.subplots(figsize=(8, 3.2))\n",
    "        ax.axvline(0.0, color='gray', ls='--', lw=0.9)\n",
    "        ax.axhline(0.0, color='gray', ls=':', lw=0.7)\n",
    "        ax.fill_between(times_ms, erp_mean - erp_sem, erp_mean + erp_sem, alpha=0.25)\n",
    "        ax.plot(times_ms, erp_mean, lw=1.6)\n",
    "        ax.set_xlabel('Time relative to event onset (ms)')\n",
    "        ax.set_ylabel('Amplitude (µV)')\n",
    "        ax.set_title(f'Event-Locked ERP — {erp_ch} (n={n_acc})')\n",
    "        plt.tight_layout()\n",
    "        plt.show()\n",
    "    else:\n",
    "        print(f'ERP: 0 accepted epochs ({n_rej} rejected, {n_bnd} out-of-bounds).')\n",
    "else:\n",
    "    print('No BIDS *_events.tsv or recording file markers attached — skipping ERP averaging.')\n",
  ];

  const cells: object[] = [
    {
      id: makeCellId("md", 0),
      cell_type: "markdown",
      metadata: {},
      source: [
        "# EEG Spectral, Trace & ERP Analysis\n\n",
        "Generated from the **Neurodesk Browser EEG Viewer** (runs offline in Pyodide with NumPy, SciPy, and Matplotlib).\n",
      ],
    },
    {
      id: makeCellId("code", 1),
      cell_type: "code",
      execution_count: null,
      metadata: {},
      outputs: [],
      source: loaderCode,
    },
    {
      id: makeCellId("code", 2),
      cell_type: "code",
      execution_count: null,
      metadata: {},
      outputs: [],
      source: plotAndPsdCode,
    },
  ];
  if (cfg.eventsTsvPath || cfg.erp) {
    cells.push({
      id: makeCellId("code", 3),
      cell_type: "code",
      execution_count: null,
      metadata: {},
      outputs: [],
      source: erpCode,
    });
  }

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
    cells,
  };
}
