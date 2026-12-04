import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";
import * as zlib from "zlib";
import { createHash } from "crypto";

/**
 * Content-addressed storage: every file version is stored once, gzip-compressed, under its SHA-256.
 * Identical contents (the same file before/after many turns) cost nothing extra.
 */
export class BlobStore {
  private known = new Set<string>();
  private cache = new Map<string, Buffer>();
  private cacheBytes = 0;
  private static readonly CACHE_LIMIT = 16 * 1024 * 1024;

  constructor(private readonly dir: string) {}

  static hash(content: Buffer | string): string {
    return createHash("sha256").update(content).digest("hex");
  }

  async init(): Promise<void> {
    await fsp.mkdir(this.dir, { recursive: true });
    for (const sub of await fsp.readdir(this.dir).catch(() => [] as string[])) {
      if (!/^[0-9a-f]{2}$/.test(sub)) continue;
      for (const f of await fsp.readdir(path.join(this.dir, sub)).catch(() => [] as string[])) {
        if (f.endsWith(".gz")) this.known.add(sub + f.slice(0, -3));
      }
    }
  }

  private file(hash: string) {
    return path.join(this.dir, hash.slice(0, 2), `${hash.slice(2)}.gz`);
  }

  has(hash: string): boolean {
    return this.known.has(hash);
  }

  /** Store content; returns its hash. Writing is skipped when the content is already stored. */
  async put(content: Buffer | string): Promise<string> {
    const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const hash = BlobStore.hash(buf);
    if (this.known.has(hash)) return hash;
    const file = this.file(hash);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, zlib.gzipSync(buf, { level: 6 }));
    await fsp.rename(tmp, file);
    this.known.add(hash);
    this.remember(hash, buf);
    return hash;
  }

  async get(hash: string): Promise<Buffer | null> {
    const hit = this.cache.get(hash);
    if (hit) return hit;
    if (!this.known.has(hash)) return null;
    try {
      const buf = zlib.gunzipSync(await fsp.readFile(this.file(hash)));
      this.remember(hash, buf);
      return buf;
    } catch {
      return null;
    }
  }

  getSync(hash: string): Buffer | null {
    const hit = this.cache.get(hash);
    if (hit) return hit;
    try { return zlib.gunzipSync(fs.readFileSync(this.file(hash))); } catch { return null; }
  }

  /** Delete every blob not in `keep`. Returns the number of bytes freed (compressed). */
  async collect(keep: Set<string>): Promise<number> {
    let freed = 0;
    for (const hash of [...this.known]) {
      if (keep.has(hash)) continue;
      const file = this.file(hash);
      freed += (await fsp.stat(file).catch(() => null))?.size || 0;
      await fsp.rm(file, { force: true });
      this.known.delete(hash);
      this.cache.delete(hash);
    }
    return freed;
  }

  async sizeOnDisk(): Promise<number> {
    let total = 0;
    for (const hash of this.known) total += (await fsp.stat(this.file(hash)).catch(() => null))?.size || 0;
    return total;
  }

  private remember(hash: string, buf: Buffer) {
    if (buf.length > 2 * 1024 * 1024) return;
    this.cache.set(hash, buf);
    this.cacheBytes += buf.length;
    for (const [k, v] of this.cache) {
      if (this.cacheBytes <= BlobStore.CACHE_LIMIT) break;
      this.cache.delete(k);
      this.cacheBytes -= v.length;
    }
  }
}
