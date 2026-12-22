// Browser WebGPU Wire Decoder for linuxemu pure-Ren WM + OpenGL + Vulkan (FD 22).
// Runs on the main thread with direct access to navigator.gpu and <canvas id="screen">.

const FMT_MAP: Record<number, GPUTextureFormat> = {
  1: "bgra8unorm",
  2: "rgba8unorm",
  3: "rgba16float",
  4: "rgba32float",
  5: "r8unorm",
  6: "rg8unorm",
  7: "r32float",
  8: "depth24plus",
  9: "depth24plus-stencil8",
  10: "depth32float",
};

const TOPO_MAP: GPUPrimitiveTopology[] = ["point-list", "line-list", "line-strip", "triangle-list", "triangle-strip"];
const CULL_MAP: GPUCullMode[] = ["none", "front", "back"];
const CMP_MAP: GPUCompareFunction[] = ["never", "less", "equal", "less-equal", "greater", "not-equal", "greater-equal", "always"];
const BLEND_MAP: GPUBlendFactor[] = [
  "zero", "one", "src", "one-minus-src", "src-alpha", "one-minus-src-alpha",
  "dst", "one-minus-dst", "dst-alpha", "one-minus-dst-alpha",
];
const VFMT_MAP: Record<number, GPUVertexFormat> = {
  1: "float32",
  2: "float32x2",
  3: "float32x3",
  4: "float32x4",
  5: "unorm8x4",
  6: "sint32",
  7: "uint32",
};
const FILTER_MAP: GPUFilterMode[] = ["nearest", "linear"];
const ADDR_MAP: GPUAddressMode[] = ["clamp-to-edge", "repeat", "mirror-repeat"];

export class WebGpuRenderer {
  readonly device: GPUDevice;
  readonly canvas: HTMLCanvasElement;
  readonly ctx: GPUCanvasContext;
  readonly canvasFormat: GPUTextureFormat;
  readonly dpr: number;
  width: number;
  height: number;

  private readonly buffers = new Map<number, GPUBuffer>();
  private readonly textures = new Map<number, GPUTexture>();
  private readonly samplers = new Map<number, GPUSampler>();
  private readonly shaders = new Map<number, GPUShaderModule>();
  private readonly bindGroups = new Map<number, GPUBindGroup>();
  private readonly pipelines = new Map<number, GPURenderPipeline | GPUComputePipeline>();
  private encoder: GPUCommandEncoder | null = null;
  private renderPass: GPURenderPassEncoder | null = null;
  private computePass: GPUComputePassEncoder | null = null;
  private backbuffer: GPUTexture | null = null;
  private backbufferW = 0;
  private backbufferH = 0;
  private backbufferHasContent = false;
  private encoderDrewBackbuffer = false;
  private presentRafId = 0;
  private wireQueue: Uint8Array[] = [];
  private wireQueuedBytes = 0;
  readonly validationErrors: string[] = [];

  static async create(canvas: HTMLCanvasElement, width: number, height: number, maxDpr = 2): Promise<WebGpuRenderer | null> {
    if (!("gpu" in navigator) || !navigator.gpu) return null;
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return null;
    const device = await adapter.requestDevice();
    return new WebGpuRenderer(device, canvas, width, height, maxDpr);
  }

  constructor(device: GPUDevice, canvas: HTMLCanvasElement, width: number, height: number, maxDpr = 2) {
    this.device = device;
    this.canvas = canvas;
    this.canvasFormat = navigator.gpu?.getPreferredCanvasFormat?.() || "bgra8unorm";
    this.dpr = Math.min(Math.max(1, window.devicePixelRatio || 1), maxDpr);
    this.width = width;
    this.height = height;
    canvas.width = Math.round(width * this.dpr);
    canvas.height = Math.round(height * this.dpr);
    canvas.style.setProperty("--screen-aspect", String(width / height));
    const ctx = canvas.getContext("webgpu") as GPUCanvasContext | null;
    if (!ctx) throw new Error("Failed to acquire WebGPU canvas context.");
    this.ctx = ctx;
    const renderAttachment = 0x10;
    const copyDst = 0x02;
    this.ctx.configure({
      device,
      format: this.canvasFormat,
      usage: renderAttachment | copyDst,
      alphaMode: "opaque",
    });
    device.addEventListener("uncapturederror", (ev) => {
      const msg = ev.error?.message || String(ev.error);
      this.validationErrors.push(msg);
      console.error("[linuxemu-webgpu]", msg);
    });
  }

  resize(width: number, height: number): void {
    if (width < 64 || height < 64) return;
    const pw = Math.round(width * this.dpr);
    const ph = Math.round(height * this.dpr);
    if (this.width === width && this.height === height && this.canvas.width === pw && this.canvas.height === ph) return;
    this.width = width;
    this.height = height;
    this.canvas.width = pw;
    this.canvas.height = ph;
    this.canvas.style.setProperty("--screen-aspect", String(width / height));
    if (this.backbuffer && (this.backbufferW !== pw || this.backbufferH !== ph)) {
      this.backbuffer.destroy();
      this.backbuffer = null;
      this.backbufferW = 0;
      this.backbufferH = 0;
      this.backbufferHasContent = false;
    }
  }

  private ensureBackbuffer(): GPUTexture {
    const pw = Math.max(1, this.canvas.width);
    const ph = Math.max(1, this.canvas.height);
    if (this.backbuffer && this.backbufferW === pw && this.backbufferH === ph) {
      return this.backbuffer;
    }
    this.backbuffer?.destroy();
    this.backbuffer = this.device.createTexture({
      size: [pw, ph, 1],
      dimension: "2d",
      format: this.canvasFormat,
      usage: 0x10 | 0x01 | 0x02, // RENDER_ATTACHMENT | COPY_SRC | COPY_DST
    });
    this.backbufferW = pw;
    this.backbufferH = ph;
    this.backbufferHasContent = false;
    return this.backbuffer;
  }

  private schedulePresent(): void {
    if (this.presentRafId !== 0) return;
    this.presentRafId = requestAnimationFrame(() => {
      this.presentRafId = 0;
      this.presentBackbuffer();
    });
  }

  private presentBackbuffer(): void {
    if (!this.backbuffer || !this.backbufferHasContent) return;
    try {
      const dst = this.ctx.getCurrentTexture();
      const w = Math.min(dst.width, this.backbufferW);
      const h = Math.min(dst.height, this.backbufferH);
      if (w <= 0 || h <= 0) return;
      const enc = this.device.createCommandEncoder();
      enc.copyTextureToTexture(
        { texture: this.backbuffer },
        { texture: dst },
        [w, h, 1],
      );
      this.device.queue.submit([enc.finish()]);
    } catch (err) {
      console.warn("[linuxemu-webgpu] present skipped:", err);
    }
  }

  private ensureEncoder(): GPUCommandEncoder {
    if (!this.encoder) this.encoder = this.device.createCommandEncoder();
    return this.encoder;
  }

  feedWireBytes(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    if (this.wireQueuedBytes === 0) {
      // Fast path: process complete commands directly from `chunk` with zero extra allocations
      const dv = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      let pos = 0;
      while (pos + 8 <= chunk.byteLength) {
        const op = dv.getUint16(pos, true);
        const plen = dv.getUint32(pos + 4, true);
        if (pos + 8 + plen > chunk.byteLength) break;
        this.execOp(op, chunk, pos + 8, plen);
        pos += 8 + plen;
      }
      if (pos < chunk.byteLength) {
        const rem = pos === 0 ? chunk : chunk.subarray(pos);
        this.wireQueue.push(rem);
        this.wireQueuedBytes = rem.byteLength;
      }
      return;
    }
    this.wireQueue.push(chunk);
    this.wireQueuedBytes += chunk.byteLength;
    // Only coalesce once at least the head packet's full payload has arrived (avoids O(N^2) copies!)
    if (this.wireQueuedBytes < 8) return;
    let need = 8;
    if (this.wireQueue[0].byteLength >= 8) {
      const hdv = new DataView(this.wireQueue[0].buffer, this.wireQueue[0].byteOffset, 8);
      need = 8 + hdv.getUint32(4, true);
    }
    if (this.wireQueuedBytes < need) return;

    const data = new Uint8Array(this.wireQueuedBytes);
    let off = 0;
    for (const c of this.wireQueue) { data.set(c, off); off += c.byteLength; }
    this.wireQueue.length = 0;
    this.wireQueuedBytes = 0;

    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let pos = 0;
    while (pos + 8 <= data.byteLength) {
      const op = dv.getUint16(pos, true);
      const plen = dv.getUint32(pos + 4, true);
      if (pos + 8 + plen > data.byteLength) break;
      this.execOp(op, data, pos + 8, plen);
      pos += 8 + plen;
    }
    if (pos < data.byteLength) {
      const rem = data.slice(pos);
      this.wireQueue.push(rem);
      this.wireQueuedBytes = rem.byteLength;
    }
  }

  private execOp(op: number, bytes: Uint8Array, off: number, len: number): void {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + off, len);
    const dev = this.device;

    switch (op) {
      case 1: {
        const id = dv.getUint32(0, true);
        const usage = dv.getUint32(4, true);
        const size = Number(dv.getBigUint64(8, true));
        this.buffers.set(id, dev.createBuffer({ size: Math.max(4, (size + 3) & ~3), usage }));
        break;
      }
      case 2: {
        const id = dv.getUint32(0, true);
        const boff = Number(dv.getBigUint64(4, true));
        const dlen = dv.getUint32(12, true);
        const buf = this.buffers.get(id);
        if (buf && dlen > 0) dev.queue.writeBuffer(buf, boff, bytes.subarray(off + 16, off + 16 + dlen));
        break;
      }
      case 3: {
        const id = dv.getUint32(0, true);
        this.buffers.get(id)?.destroy();
        this.buffers.delete(id);
        break;
      }
      case 4: {
        const id = dv.getUint32(0, true);
        const w = dv.getUint32(4, true), h = dv.getUint32(8, true), d = dv.getUint32(12, true);
        const dim = dv.getUint32(16, true);
        const fmt = FMT_MAP[dv.getUint32(20, true)] || "bgra8unorm";
        const usage = dv.getUint32(24, true);
        const mips = dv.getUint32(28, true);
        const dimension: GPUTextureDimension = dim === 1 ? "1d" : dim === 3 ? "3d" : "2d";
        this.textures.set(id, dev.createTexture({
          size: [w, h, d], dimension, format: fmt, usage, mipLevelCount: Math.max(1, mips),
        }));
        break;
      }
      case 5: {
        const id = dv.getUint32(0, true);
        const x = dv.getUint32(4, true), y = dv.getUint32(8, true), z = dv.getUint32(12, true);
        const w = dv.getUint32(16, true), h = dv.getUint32(20, true), d = dv.getUint32(24, true);
        const bpr = dv.getUint32(28, true), rpi = dv.getUint32(32, true), mip = dv.getUint32(36, true);
        const dlen = dv.getUint32(40, true);
        const tex = this.textures.get(id);
        if (tex && dlen > 0) {
          dev.queue.writeTexture(
            { texture: tex, mipLevel: mip, origin: [x, y, z] },
            bytes.subarray(off + 44, off + 44 + dlen),
            { bytesPerRow: bpr, rowsPerImage: rpi },
            [w, h, d],
          );
        }
        break;
      }
      case 6: {
        const id = dv.getUint32(0, true);
        this.textures.get(id)?.destroy();
        this.textures.delete(id);
        break;
      }
      case 7: {
        const id = dv.getUint32(0, true);
        this.samplers.set(id, dev.createSampler({
          magFilter: FILTER_MAP[dv.getUint32(4, true)] || "linear",
          minFilter: FILTER_MAP[dv.getUint32(8, true)] || "linear",
          mipmapFilter: FILTER_MAP[dv.getUint32(12, true)] || "linear",
          addressModeU: ADDR_MAP[dv.getUint32(16, true)] || "clamp-to-edge",
          addressModeV: ADDR_MAP[dv.getUint32(20, true)] || "clamp-to-edge",
          addressModeW: ADDR_MAP[dv.getUint32(24, true)] || "clamp-to-edge",
        }));
        break;
      }
      case 8: {
        const id = dv.getUint32(0, true);
        const slen = dv.getUint32(4, true);
        const code = new TextDecoder().decode(bytes.subarray(off + 8, off + 8 + slen));
        this.shaders.set(id, dev.createShaderModule({ code }));
        break;
      }
      case 9: {
        const id = dv.getUint32(0, true);
        const pipeId = dv.getUint32(4, true);
        const groupIdx = dv.getUint32(8, true);
        const count = dv.getUint32(12, true);
        const pipe = this.pipelines.get(pipeId);
        if (!pipe) break;
        const entries: GPUBindGroupEntry[] = [];
        let p = 16;
        for (let i = 0; i < count; i++) {
          const binding = dv.getUint32(p, true);
          const kind = dv.getUint32(p + 4, true);
          const resId = dv.getUint32(p + 8, true);
          const boff = dv.getUint32(p + 12, true);
          const bsize = dv.getUint32(p + 16, true);
          p += 20;
          if (kind === 1) {
            const buf = this.buffers.get(resId);
            if (buf) entries.push({ binding, resource: bsize > 0 ? { buffer: buf, offset: boff, size: bsize } : { buffer: buf, offset: boff } });
          } else if (kind === 2) {
            const tex = this.textures.get(resId);
            if (tex) entries.push({ binding, resource: tex.createView() });
          } else if (kind === 3) {
            const smp = this.samplers.get(resId);
            if (smp) entries.push({ binding, resource: smp });
          }
        }
        this.bindGroups.set(id, dev.createBindGroup({ layout: pipe.getBindGroupLayout(groupIdx), entries }));
        break;
      }
      case 10: {
        const id = dv.getUint32(0, true);
        const vsId = dv.getUint32(4, true), fsId = dv.getUint32(8, true);
        const colorFmtId = dv.getUint32(12, true);
        const colorFmt = colorFmtId === 1 ? this.canvasFormat : (FMT_MAP[colorFmtId] || this.canvasFormat);
        const depthFmtId = dv.getUint32(16, true);
        const topo = TOPO_MAP[dv.getUint32(20, true)] || "triangle-list";
        const cull = CULL_MAP[dv.getUint32(24, true)] || "none";
        const frontFace: GPUFrontFace = dv.getUint32(28, true) ? "ccw" : "cw";
        const depthTest = dv.getUint32(32, true) !== 0;
        const depthWrite = dv.getUint32(36, true) !== 0;
        const depthCmp = CMP_MAP[dv.getUint32(40, true)] || "less";
        const blendEn = dv.getUint32(44, true) !== 0;
        const srcRgb = BLEND_MAP[dv.getUint32(48, true)] || "one";
        const dstRgb = BLEND_MAP[dv.getUint32(52, true)] || "zero";
        const srcA = BLEND_MAP[dv.getUint32(56, true)] || "one";
        const dstA = BLEND_MAP[dv.getUint32(60, true)] || "zero";
        const vbufCnt = dv.getUint32(64, true);
        let p = 68;
        const buffers: GPUVertexBufferLayout[] = [];
        for (let b = 0; b < vbufCnt; b++) {
          const stride = dv.getUint32(p, true);
          const stepMode: GPUVertexStepMode = dv.getUint32(p + 4, true) === 1 ? "instance" : "vertex";
          const acnt = dv.getUint32(p + 8, true);
          p += 12;
          const attributes: GPUVertexAttribute[] = [];
          for (let a = 0; a < acnt; a++) {
            const loc = dv.getUint32(p, true);
            const fmt = VFMT_MAP[dv.getUint32(p + 4, true)] || "float32x4";
            const aoff = dv.getUint32(p + 8, true);
            p += 12;
            attributes.push({ shaderLocation: loc, format: fmt, offset: aoff });
          }
          buffers.push({ arrayStride: stride, stepMode, attributes });
        }
        const vsLen = dv.getUint32(p, true); p += 4;
        const vsEntry = new TextDecoder().decode(bytes.subarray(off + p, off + p + vsLen)) || "main"; p += vsLen;
        const fsLen = dv.getUint32(p, true); p += 4;
        const fsEntry = new TextDecoder().decode(bytes.subarray(off + p, off + p + fsLen)) || "main";
        const vsMod = this.shaders.get(vsId), fsMod = this.shaders.get(fsId);
        if (!vsMod || !fsMod) break;
        const target: GPUColorTargetState = { format: colorFmt };
        if (blendEn) {
          target.blend = {
            color: { srcFactor: srcRgb, dstFactor: dstRgb, operation: "add" },
            alpha: { srcFactor: srcA, dstFactor: dstA, operation: "add" },
          };
        }
        const desc: GPURenderPipelineDescriptor = {
          layout: "auto",
          vertex: { module: vsMod, entryPoint: vsEntry, buffers },
          fragment: { module: fsMod, entryPoint: fsEntry, targets: [target] },
          primitive: { topology: topo, cullMode: cull, frontFace },
        };
        if (depthFmtId !== 0) {
          desc.depthStencil = {
            format: FMT_MAP[depthFmtId] || "depth24plus",
            depthWriteEnabled: depthWrite,
            depthCompare: depthTest ? depthCmp : "always",
          };
        }
        this.pipelines.set(id, dev.createRenderPipeline(desc));
        break;
      }
      case 11: {
        const id = dv.getUint32(0, true);
        const csId = dv.getUint32(4, true);
        const elen = dv.getUint32(8, true);
        const entry = new TextDecoder().decode(bytes.subarray(off + 12, off + 12 + elen)) || "main";
        const csMod = this.shaders.get(csId);
        if (csMod) {
          this.pipelines.set(id, dev.createComputePipeline({ layout: "auto", compute: { module: csMod, entryPoint: entry } }));
        }
        break;
      }
      case 13: this.bindGroups.delete(dv.getUint32(0, true)); break;
      case 20: {
        const colorTexId = dv.getUint32(0, true);
        const loadClear = dv.getUint32(4, true) !== 0;
        const r = dv.getFloat32(8, true), g = dv.getFloat32(12, true), b = dv.getFloat32(16, true), a = dv.getFloat32(20, true);
        const depthTexId = dv.getUint32(24, true);
        const depthClearOp = dv.getUint32(28, true) !== 0;
        const depthVal = dv.getFloat32(32, true);
        if (this.renderPass) { this.renderPass.end(); this.renderPass = null; }
        if (this.computePass) { this.computePass.end(); this.computePass = null; }
        if (this.encoder && ((colorTexId === 0) !== this.encoderDrewBackbuffer || colorTexId === 0)) {
          // Isolate desktop composite passes from offscreen guest GL passes onto separate encoders
          // so an invalid guest GL draw command can never poison or blank the screen frame.
          dev.queue.submit([this.encoder.finish()]);
          this.encoder = null;
          if (this.encoderDrewBackbuffer) {
            this.encoderDrewBackbuffer = false;
            this.backbufferHasContent = true;
            this.schedulePresent();
          }
        }
        const view = colorTexId === 0 ? this.ensureBackbuffer().createView() : this.textures.get(colorTexId)?.createView();
        if (!view) break;
        if (colorTexId === 0) this.encoderDrewBackbuffer = true;
        const rpDesc: GPURenderPassDescriptor = {
          colorAttachments: [{ view, loadOp: loadClear ? "clear" : "load", storeOp: "store", clearValue: { r, g, b, a } }],
        };
        if (depthTexId !== 0 && this.textures.has(depthTexId)) {
          rpDesc.depthStencilAttachment = {
            view: this.textures.get(depthTexId)!.createView(),
            depthLoadOp: depthClearOp ? "clear" : "load",
            depthStoreOp: "store",
            depthClearValue: depthVal,
          };
        }
        this.renderPass = this.ensureEncoder().beginRenderPass(rpDesc);
        break;
      }
      case 21: {
        const p = this.pipelines.get(dv.getUint32(0, true));
        if (p && this.renderPass) this.renderPass.setPipeline(p as GPURenderPipeline);
        break;
      }
      case 22: {
        const gidx = dv.getUint32(0, true), bg = this.bindGroups.get(dv.getUint32(4, true));
        if (bg) {
          if (this.renderPass) this.renderPass.setBindGroup(gidx, bg);
          else if (this.computePass) this.computePass.setBindGroup(gidx, bg);
        }
        break;
      }
      case 23: {
        const slot = dv.getUint32(0, true), buf = this.buffers.get(dv.getUint32(4, true)), boff = Number(dv.getBigUint64(8, true));
        if (buf && this.renderPass) this.renderPass.setVertexBuffer(slot, buf, boff);
        break;
      }
      case 24: {
        const buf = this.buffers.get(dv.getUint32(0, true)), fmt = dv.getUint32(4, true) ? "uint32" : "uint16", boff = Number(dv.getBigUint64(8, true));
        if (buf && this.renderPass) this.renderPass.setIndexBuffer(buf, fmt, boff);
        break;
      }
      case 25:
        this.renderPass?.setViewport(dv.getFloat32(0, true), dv.getFloat32(4, true), dv.getFloat32(8, true), dv.getFloat32(12, true), dv.getFloat32(16, true), dv.getFloat32(20, true));
        break;
      case 26:
        this.renderPass?.setScissorRect(dv.getUint32(0, true), dv.getUint32(4, true), dv.getUint32(8, true), dv.getUint32(12, true));
        break;
      case 27:
        this.renderPass?.draw(dv.getUint32(0, true), dv.getUint32(4, true), dv.getUint32(8, true), dv.getUint32(12, true));
        break;
      case 28:
        this.renderPass?.drawIndexed(dv.getUint32(0, true), dv.getUint32(4, true), dv.getUint32(8, true), dv.getInt32(12, true), dv.getUint32(16, true));
        break;
      case 29:
        if (this.renderPass) { this.renderPass.end(); this.renderPass = null; }
        break;
      case 30:
        this.computePass = this.ensureEncoder().beginComputePass();
        break;
      case 31: {
        const p = this.pipelines.get(dv.getUint32(0, true));
        if (p && this.computePass) this.computePass.setPipeline(p as GPUComputePipeline);
        break;
      }
      case 32:
        this.computePass?.dispatchWorkgroups(dv.getUint32(0, true), dv.getUint32(4, true), dv.getUint32(8, true));
        break;
      case 33:
        if (this.computePass) { this.computePass.end(); this.computePass = null; }
        break;
      case 34: {
        const src = this.buffers.get(dv.getUint32(0, true)), soff = Number(dv.getBigUint64(4, true));
        const dst = this.buffers.get(dv.getUint32(12, true)), doff = Number(dv.getBigUint64(16, true));
        const sz = Number(dv.getBigUint64(24, true));
        if (src && dst) this.ensureEncoder().copyBufferToBuffer(src, soff, dst, doff, sz);
        break;
      }
      case 35: {
        const tex = this.textures.get(dv.getUint32(0, true));
        const x = dv.getUint32(4, true), y = dv.getUint32(8, true), w = dv.getUint32(12, true), h = dv.getUint32(16, true);
        const dst = this.buffers.get(dv.getUint32(20, true)), bpr = dv.getUint32(24, true);
        if (tex && dst && w > 0 && h > 0) {
          this.ensureEncoder().copyTextureToBuffer({ texture: tex, origin: [x, y, 0] }, { buffer: dst, bytesPerRow: bpr, rowsPerImage: h }, [w, h, 1]);
        }
        break;
      }
      case 36: {
        const src = this.buffers.get(dv.getUint32(0, true)), boff = Number(dv.getBigUint64(4, true));
        const bpr = dv.getUint32(12, true), rpi = dv.getUint32(16, true);
        const tex = this.textures.get(dv.getUint32(20, true));
        const x = dv.getUint32(24, true), y = dv.getUint32(28, true), z = dv.getUint32(32, true);
        const w = dv.getUint32(36, true), h = dv.getUint32(40, true), d = dv.getUint32(44, true);
        if (src && tex && w > 0 && h > 0 && d > 0) {
          this.ensureEncoder().copyBufferToTexture({ buffer: src, offset: boff, bytesPerRow: bpr, rowsPerImage: rpi }, { texture: tex, origin: [x, y, z] }, [w, h, d]);
        }
        break;
      }
      case 38: {
        if (this.renderPass) { this.renderPass.end(); this.renderPass = null; }
        if (this.computePass) { this.computePass.end(); this.computePass = null; }
        if (this.encoder) {
          dev.queue.submit([this.encoder.finish()]);
          this.encoder = null;
        }
        if (this.encoderDrewBackbuffer) {
          this.encoderDrewBackbuffer = false;
          this.backbufferHasContent = true;
          this.schedulePresent();
        }
        break;
      }
      case 41:
        this.resize(dv.getUint32(0, true), dv.getUint32(4, true));
        break;
    }
  }
}
