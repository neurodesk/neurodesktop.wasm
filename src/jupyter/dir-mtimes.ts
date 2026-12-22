/**
 * Tracks stable directory modification timestamps for JupyterLab's Contents API
 * (where virtual in-memory / mounted directories may lack native mtimes).
 */
export class DirMtimeCache {
  private readonly mtimes = new Map<string, number>();

  stable(path: string, mtimeMs?: number): number {
    if (typeof mtimeMs === "number" && Number.isFinite(mtimeMs) && mtimeMs > 0) {
      this.mtimes.set(path, mtimeMs);
      return mtimeMs;
    }
    let cached = this.mtimes.get(path);
    if (cached === undefined) {
      cached = Date.now();
      this.mtimes.set(path, cached);
    }
    return cached;
  }

  rename(from: string, to: string): void {
    const prefix = `${from}/`;
    for (const [key, value] of [...this.mtimes]) {
      if (key === from) {
        this.mtimes.delete(key);
        this.mtimes.set(to, value);
      } else if (key.startsWith(prefix)) {
        this.mtimes.delete(key);
        this.mtimes.set(`${to}/${key.slice(prefix.length)}`, value);
      }
    }
  }

  delete(path: string): void {
    const prefix = `${path}/`;
    for (const key of [...this.mtimes.keys()]) {
      if (key === path || key.startsWith(prefix)) this.mtimes.delete(key);
    }
  }
}
