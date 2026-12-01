const encoder = new TextEncoder();
const BLOCK = 512;

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, "0") + "\0";
}

function header(name: string, size: number, type: string, link = ""): Uint8Array {
  const block = new Uint8Array(BLOCK);
  const put = (text: string, offset: number, width: number) => block.set(encoder.encode(text).subarray(0, width), offset);
  put(name, 0, 100);
  put(octal(type === "5" ? 0o755 : type === "2" ? 0o777 : 0o644, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(size, 12), 124, 12);
  put(octal(Math.floor(Date.now() / 1000), 12), 136, 12);
  put("        ", 148, 8);
  put(type, 156, 1);
  put(link, 157, 100);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  let sum = 0;
  for (const byte of block) sum += byte;
  put(octal(sum, 7) + " ", 148, 8);
  return block;
}

/** A pax header record for names and link targets that ustar cannot hold. */
function pax(name: string, link: string): Uint8Array | undefined {
  const records: string[] = [];
  const record = (key: string, value: string) => {
    const body = ` ${key}=${value}\n`;
    // The length counts its own digits.
    const size = encoder.encode(body).length;
    let length = size + 1;
    while (String(length).length + size !== length) length = String(length).length + size;
    records.push(`${length}${body}`);
  };
  if (encoder.encode(name).length > 99) record("path", name);
  if (encoder.encode(link).length > 99) record("linkpath", link);
  if (!records.length) return undefined;
  const data = encoder.encode(records.join(""));
  return concat([header("PaxHeader", data.length, "x"), data, new Uint8Array(padding(data.length))]);
}

function padding(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Writes a tar archive (ustar, with pax records for long names) to a stream. */
export class TarWriter {
  private readonly writer: WritableStreamDefaultWriter<Uint8Array | string>;

  constructor(stream: WritableStream<Uint8Array | string>) {
    this.writer = stream.getWriter();
  }

  private async entry(name: string, size: number, type: string, link = ""): Promise<void> {
    const extended = pax(name, link);
    if (extended) await this.writer.write(extended);
    await this.writer.write(header(name.slice(0, 99), size, type, link.slice(0, 99)));
  }

  async file(name: string, data: Uint8Array): Promise<void> {
    await this.entry(name, data.length, "0");
    if (data.length) await this.writer.write(data);
    const pad = padding(data.length);
    if (pad) await this.writer.write(new Uint8Array(pad));
  }

  /** A file whose bytes arrive as a stream of exactly `size` bytes. */
  async stream(name: string, size: number, body: ReadableStream<Uint8Array>): Promise<void> {
    await this.entry(name, size, "0");
    let written = 0;
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = value.subarray(0, Math.max(0, size - written));
      if (take.length) await this.writer.write(take);
      written += take.length;
    }
    if (written < size) throw new Error(`${name}: the download ended early (${written} of ${size} bytes)`);
    const pad = padding(size);
    if (pad) await this.writer.write(new Uint8Array(pad));
  }

  async symlink(name: string, target: string): Promise<void> {
    await this.entry(name, 0, "2", target);
  }

  async close(): Promise<void> {
    await this.writer.write(new Uint8Array(BLOCK * 2));
    this.writer.releaseLock();
  }
}
