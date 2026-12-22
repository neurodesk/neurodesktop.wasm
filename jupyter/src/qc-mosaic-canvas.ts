import type { NiftiMosaicResult } from "./nifti-slices.ts";
import type { OverlayDisplayMode } from "./qc-entries.ts";

/**
 * Renders the 3 orthogonal slices plus optional color-blind-safe cyan/magenta overlay
 * tint and/or display-space 1px contours onto `canvas`.
 */
export function drawMosaicCanvas(
  canvas: HTMLCanvasElement,
  mosaic: NiftiMosaicResult,
  overlayMode: OverlayDisplayMode,
): void {
  const panelW = 104;
  const panelH = 104;
  const gap = 4;
  const totalW = panelW * 3 + gap * 2;
  const totalH = panelH + 16;
  canvas.width = totalW;
  canvas.height = totalH;
  canvas.style.width = "100%";
  canvas.style.height = "auto";

  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.fillStyle = "#111318";
  ctx.fillRect(0, 0, totalW, totalH);

  const tmp = document.createElement("canvas");
  const tmpCtx = tmp.getContext("2d");
  if (!tmpCtx) return;

  const ovTmp = document.createElement("canvas");
  const ovTmpCtx = ovTmp.getContext("2d");

  mosaic.planes.forEach((plane, idx) => {
    tmp.width = plane.width;
    tmp.height = plane.height;
    const imgData = tmpCtx.createImageData(plane.width, plane.height);
    imgData.data.set(plane.rgba);
    tmpCtx.putImageData(imgData, 0, 0);

    const x0 = idx * (panelW + gap);
    const scale = Math.min(panelW / Math.max(1e-6, plane.aspectW), panelH / Math.max(1e-6, plane.aspectH));
    const dw = Math.max(1, Math.round(plane.aspectW * scale));
    const dh = Math.max(1, Math.round(plane.aspectH * scale));
    const dx = x0 + Math.floor((panelW - dw) / 2);
    const dy = Math.floor((panelH - dh) / 2);

    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(tmp, 0, 0, plane.width, plane.height, dx, dy, dw, dh);

    // Draw overlay tint and/or crisp 1px contours in display space using cyan/magenta (color-blind safe).
    if (overlayMode !== "off" && plane.overlayLabels && ovTmpCtx) {
      const labels = plane.overlayLabels;
      const w = plane.width;
      const h = plane.height;

      if (overlayMode === "tint" || overlayMode === "both") {
        ovTmp.width = w;
        ovTmp.height = h;
        const ovImg = ovTmpCtx.createImageData(w, h);
        const d = ovImg.data;
        for (let i = 0; i < labels.length; i++) {
          const lbl = labels[i];
          if (lbl === 0) continue;
          const off = i * 4;
          // Alternate cyan and magenta for multi-label dseg; cyan for single masks.
          if (lbl % 2 === 1) {
            d[off] = 0;
            d[off + 1] = 212;
            d[off + 2] = 255;
            d[off + 3] = 84;
          } else {
            d[off] = 255;
            d[off + 1] = 102;
            d[off + 2] = 204;
            d[off + 3] = 84;
          }
        }
        ovTmpCtx.putImageData(ovImg, 0, 0);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(ovTmp, 0, 0, w, h, dx, dy, dw, dh);
      }

      if (overlayMode === "contour" || overlayMode === "both") {
        // Sample nearest label at each display pixel and draw 1px boundary where 4-neighbor label differs.
        const contourImg = ctx.getImageData(dx, dy, dw, dh);
        const out = contourImg.data;
        const dispLabels = new Int32Array(dw * dh);
        for (let py = 0; py < dh; py++) {
          const sy = Math.min(h - 1, Math.floor((py / dh) * h));
          for (let px = 0; px < dw; px++) {
            const sx = Math.min(w - 1, Math.floor((px / dw) * w));
            dispLabels[py * dw + px] = labels[sy * w + sx];
          }
        }
        for (let py = 0; py < dh; py++) {
          for (let px = 0; px < dw; px++) {
            const lbl = dispLabels[py * dw + px];
            if (lbl === 0) continue;
            const isEdge =
              px === 0 ||
              px === dw - 1 ||
              py === 0 ||
              py === dh - 1 ||
              dispLabels[py * dw + (px - 1)] !== lbl ||
              dispLabels[py * dw + (px + 1)] !== lbl ||
              dispLabels[(py - 1) * dw + px] !== lbl ||
              dispLabels[(py + 1) * dw + px] !== lbl;
            if (isEdge) {
              const off = (py * dw + px) * 4;
              if (lbl % 2 === 1) {
                out[off] = 0;
                out[off + 1] = 224;
                out[off + 2] = 255;
                out[off + 3] = 255;
              } else {
                out[off] = 255;
                out[off + 1] = 112;
                out[off + 2] = 216;
                out[off + 3] = 255;
              }
            }
          }
        }
        ctx.putImageData(contourImg, dx, dy);
      }
    }

    if (plane.edges) {
      ctx.fillStyle = "rgba(240, 244, 250, 0.85)";
      ctx.font = "bold 8px system-ui, sans-serif";
      ctx.textAlign = "left";
      ctx.fillText(plane.edges.left, x0 + 3, panelH / 2 + 3);
      ctx.textAlign = "right";
      ctx.fillText(plane.edges.right, x0 + panelW - 3, panelH / 2 + 3);
      ctx.textAlign = "center";
      ctx.fillText(plane.edges.top, x0 + panelW / 2, 9);
      ctx.fillText(plane.edges.bottom, x0 + panelW / 2, panelH - 3);
    }

    ctx.fillStyle = "#9aa1ad";
    ctx.font = "9px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(plane.label, x0 + panelW / 2, panelH + 12);
  });
}
