/**
 * The page's link to a running QSMxT TUI: the page changes the open TUI's settings without
 * restarting it, and the TUI says what it has chosen. QSMxT's side is `crates/qsmxt-tui/src/browser.rs`
 * (branch browser-tui-bridge), whose module header is the full protocol.
 *
 * Page → TUI: `shell.sendToTui(message)` (true when a TUI took it) queues a JSON object on the
 * running process; the TUI takes queued messages each pass of its event loop (`qsmxt.page_command`,
 * at most ~100 ms later) and applies them as if the user had edited the form, then redraws. Keys of
 * one message are applied in this order:
 *
 *   { "set": { "bids_dir": "/data/x", "output_dir": "/data/x-out", "config_file": "/data/c.toml" } }
 *       (null clears a field; setting bids_dir switches the input to BIDS)
 *   { "input_mode": "bids" | "nifti" | "dicom" | "example" }
 *   { "load_config": "/data/pipeline_config.toml" }          the file's settings onto the rows
 *   { "flags": ["--qsm-algorithm", "rts", "--do-r2starmap"] } qsmxt run's flags onto the rows
 *   { "set_mask": "phase-quality,threshold:otsu,erode:1" }    or [sections], or
 *   { "set_mask": { "sections": [...], "combine": "or" | "and", "refine": ["erode:1"] } }
 *   { "tab": "input" | "pipeline" | "reconstruction" | "execution" | "methods" }
 *   { "run": true }                                           as the TUI's own Run (F5)
 *
 * The TUI's footer says what the page changed; unknown keys are ignored with a note there.
 *
 * TUI → page: events through `qsmxt.event`, next to `qsmxt run`'s: `tui_state` (below) whenever
 * it changes and once at the start, and `tui_run_started` ({ bids_dir, output_dir, command }) when
 * the TUI hands over to its run.
 */

export interface TuiMessage {
  set?: { bids_dir?: string | null; output_dir?: string | null; config_file?: string | null };
  input_mode?: "bids" | "nifti" | "dicom" | "example";
  load_config?: string;
  flags?: string[];
  set_mask?: string | string[] | { sections?: string[]; combine?: "or" | "and"; refine?: string[] };
  tab?: "input" | "pipeline" | "reconstruction" | "execution" | "methods";
  run?: boolean;
}

export interface TuiState {
  event: "tui_state";
  tab: string;
  input_mode: string;
  bids_dir: string;
  output_dir: string;
  config_file: string;
}

/** The messages that put a BIDS directory in the TUI and show it there. */
export function chooseIn(dir: string): TuiMessage {
  return { set: { bids_dir: dir }, tab: "input" };
}
