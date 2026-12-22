import type { Niivue } from "@niivue/niivue";

export interface CineControllerHost {
  nv: Niivue;
  cineBtn?: HTMLButtonElement;
  cineFpsSelect?: HTMLSelectElement;
  frameInput?: HTMLInputElement;
  frameLabel?: HTMLElement;
  isDisposed: () => boolean;
  isReady: () => boolean;
  activeVolumeIndex: () => number;
  getCurrentFrame4D: () => number;
  setCurrentFrame4D: (frame: number) => void;
  refreshRoiStatsPanel: () => void;
  refreshTimeSeriesPanel: () => void;
  refreshRegQc?: () => void;
  refreshHistogram?: () => void;
  emitStateChange: () => void;
}

export interface CineController {
  isPlaying: () => boolean;
  getFps: () => number;
  setFps: (fps: number) => void;
  stop: () => void;
  setCinePlayback: (playing: boolean, fps?: number) => void;
  setFrame4D: (frame: number) => void;
  handleNativeFrameChange: (volume: { id?: string; nFrame4D?: number } | undefined, frame: number) => void;
  dispose: () => void;
}

/**
 * Self-contained 4D cine playback & frame stepping controller extracted from `view.ts`.
 * Automatically pauses playback when the browser tab becomes hidden and cleans up timers on dispose.
 */
export function createCineController(host: CineControllerHost): CineController {
  const { nv, cineBtn, cineFpsSelect, frameInput, frameLabel } = host;

  let cinePlaying = false;
  let cineFps = 2;
  let cineTimer: ReturnType<typeof setTimeout> | undefined;
  let insideSetFrame4D = false;

  function stop(): void {
    cinePlaying = false;
    if (cineTimer !== undefined) {
      clearTimeout(cineTimer);
      cineTimer = undefined;
    }
    if (cineBtn) {
      cineBtn.textContent = "Play";
      cineBtn.classList.remove("nv-btn-active");
      cineBtn.setAttribute("aria-pressed", "false");
    }
  }

  function scheduleNextCineTick(): void {
    if (!cinePlaying || host.isDisposed() || !host.isReady()) return;
    const delayMs = Math.max(50, Math.round(1000 / Math.max(1, cineFps)));
    cineTimer = setTimeout(() => {
      cineTimer = undefined;
      if (!cinePlaying || host.isDisposed() || !host.isReady()) return;
      const idx = host.activeVolumeIndex();
      if (idx < 0) {
        stop();
        return;
      }
      const vol = nv.volumes[idx];
      const frames = Math.max(1, (vol as unknown as { nFrame4D?: number }).nFrame4D ?? 1);
      if (frames <= 1) {
        stop();
        return;
      }
      const nextFrame = (host.getCurrentFrame4D() + 1) % frames;
      setFrame4D(nextFrame);
      scheduleNextCineTick();
    }, delayMs);
  }

  function setCinePlayback(playing: boolean, fps?: number): void {
    if (fps !== undefined && Number.isFinite(fps) && fps >= 1 && fps <= 30) {
      cineFps = Math.round(fps);
      if (cineFpsSelect) cineFpsSelect.value = String(cineFps);
    }
    if (!playing) {
      stop();
      // Refresh suspended panels once playback pauses.
      host.refreshRoiStatsPanel();
      host.refreshTimeSeriesPanel();
      host.refreshRegQc?.();
      host.refreshHistogram?.();
      host.emitStateChange();
      return;
    }
    const idx = host.activeVolumeIndex();
    if (host.isDisposed() || !host.isReady() || idx < 0) return;
    const frames = Math.max(1, (nv.volumes[idx] as unknown as { nFrame4D?: number }).nFrame4D ?? 1);
    if (frames <= 1) return;
    stop();
    cinePlaying = true;
    if (cineBtn) {
      cineBtn.textContent = "Pause";
      cineBtn.classList.add("nv-btn-active");
      cineBtn.setAttribute("aria-pressed", "true");
    }
    scheduleNextCineTick();
  }

  function setFrame4D(frame: number): void {
    const idx = host.activeVolumeIndex();
    if (host.isDisposed() || !host.isReady() || idx < 0) return;
    const vol = nv.volumes[idx];
    const frames = Math.max(1, (vol as unknown as { nFrame4D?: number }).nFrame4D ?? 1);
    const clamped = Math.max(0, Math.min(Math.floor(frame), frames - 1));
    host.setCurrentFrame4D(clamped);
    insideSetFrame4D = true;
    try {
      nv.setFrame4D(vol.id, clamped);
    } finally {
      insideSetFrame4D = false;
    }
    if (frameInput) frameInput.value = String(clamped);
    if (frameLabel) frameLabel.textContent = `4D ${clamped + 1}/${frames}`;
    if (!cinePlaying) {
      host.refreshRoiStatsPanel();
      host.refreshTimeSeriesPanel();
      host.refreshRegQc?.();
      host.refreshHistogram?.();
      host.emitStateChange();
    }
  }

  function handleNativeFrameChange(volume: { id?: string; nFrame4D?: number } | undefined, frame: number): void {
    if (insideSetFrame4D || host.isDisposed() || !host.isReady()) return;
    const idx = host.activeVolumeIndex();
    const activeVol = idx >= 0 ? nv.volumes[idx] : undefined;
    if (activeVol && volume?.id === activeVol.id) {
      const frames = Math.max(1, (activeVol as unknown as { nFrame4D?: number }).nFrame4D ?? 1);
      const clamped = Math.max(0, Math.min(Math.floor(frame), frames - 1));
      host.setCurrentFrame4D(clamped);
      if (frameInput) frameInput.value = String(clamped);
      if (frameLabel) frameLabel.textContent = `4D ${clamped + 1}/${frames}`;
    }
    if (!cinePlaying) {
      host.refreshRoiStatsPanel();
      host.refreshTimeSeriesPanel();
      host.refreshRegQc?.();
      host.refreshHistogram?.();
      host.emitStateChange();
    }
  }

  const onVisibilityChange = () => {
    if (document.hidden && cinePlaying) setCinePlayback(false);
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  return {
    isPlaying: () => cinePlaying,
    getFps: () => cineFps,
    setFps: (fps) => {
      cineFps = Math.max(1, fps || 2);
    },
    stop,
    setCinePlayback,
    setFrame4D,
    handleNativeFrameChange,
    dispose: () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    },
  };
}
