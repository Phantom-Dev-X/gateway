/**
 * Local collector for the Meta AI capture bridge.
 *
 * The DeepSeek path earned its keep with a JSONL log you can open from the command
 * palette; this is the same idea for Meta AI, which (unlike DeepSeek) we currently
 * understand only through DOM captures. The bridge POSTs newline-delimited records here
 * and they land in one file, so the request shape and any anti-bot puzzle can be read
 * straight off disk.
 *
 * Deliberately dumb: accept newline-delimited JSON, bound each line, cap the file, never
 * block the caller and never parse anything into behaviour.
 */
import * as fs from "fs";
import * as http from "http";
import * as path from "path";

export interface MetaCaptureStatus {
  /** Where the records are written. */
  file: string;
  /** Port the collector actually bound. */
  port: number | null;
  records: number;
  bytes: number;
  /** Set when the collector could not bind any port. */
  error: string | null;
}

const MAX_LINE = 200_000;          // one record; longer lines are cut, not rejected
const MAX_FILE = 8_000_000;        // then the file is rotated to .previous
const DEFAULT_PORTS = [8792, 8793, 8794];

export class MetaCaptureLog {
  readonly file: string;
  private server: http.Server | null = null;
  private port: number | null = null;
  private records = 0;
  private bytes = 0;
  private writeError: string | null = null;
  private readonly ports: number[];

  constructor(directory: string, ports: number[] = DEFAULT_PORTS) {
    this.file = path.join(directory, "meta-capture", "meta-capture.jsonl");
    this.ports = ports;
  }

  /** Bind the first free port and start accepting records. Safe to call twice. */
  async start(): Promise<MetaCaptureStatus> {
    if (this.server) return this.status();
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    this.bytes = await fs.promises.stat(this.file).then((s) => s.size).catch(() => 0);

    for (const port of this.ports) {
      const server = http.createServer((req, res) => this.handle(req, res));
      const bound = await new Promise<boolean>((resolve) => {
        const onError = () => resolve(false);
        server.once("error", onError);
        server.listen(port, "127.0.0.1", () => {
          server.removeListener("error", onError);
          resolve(true);
        });
      });
      if (bound) {
        this.server = server;
        this.port = port;
        return this.status();
      }
      try { server.close(); } catch { /* never bound */ }
    }
    this.writeError = `Could not bind any capture port (${this.ports.join(", ")}).`;
    return this.status();
  }

  stop(): void {
    if (!this.server) return;
    try { this.server.close(); } catch { /* */ }
    this.server = null;
    this.port = null;
  }

  status(): MetaCaptureStatus {
    return { file: this.file, port: this.port, records: this.records, bytes: this.bytes, error: this.writeError };
  }

  /** Make sure the file exists so the "open log" command always has something to show. */
  async ensure(): Promise<string> {
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    await fs.promises.appendFile(this.file, "", "utf8");
    return this.file;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = String(req.url || "");
    if (req.method === "OPTIONS") { this.cors(res); res.writeHead(204); res.end(); return; }

    if (req.method === "GET" && url.startsWith("/kairo-meta-log/status")) {
      this.cors(res);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...this.status() }));
      return;
    }

    if (req.method !== "POST" || !url.startsWith("/kairo-meta-log")) {
      this.cors(res);
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "not found" }));
      return;
    }

    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
      if (body.length > MAX_LINE * 40) { try { req.destroy(); } catch { /* */ } }
    });
    req.on("end", () => {
      const accepted = this.append(body);
      this.cors(res);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, accepted, ...this.status() }));
    });
  }

  private cors(res: http.ServerResponse): void {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "content-type");
    res.setHeader("access-control-allow-methods", "POST, GET, OPTIONS");
  }

  /**
   * Append newline-delimited JSON. A malformed line is skipped, never written — the log is
   * only useful if every line parses.
   */
  append(text: string): number {
    const lines: string[] = [];
    for (const raw of String(text || "").split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      try { JSON.parse(line); } catch { continue; }
      lines.push(line.length > MAX_LINE ? line.slice(0, MAX_LINE) : line);
    }
    if (!lines.length) return 0;

    const payload = lines.join("\n") + "\n";
    try {
      // Self-sufficient: a POST can arrive before start() ran, and a missing directory must
      // not silently swallow records.
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      if (this.bytes + Buffer.byteLength(payload) > MAX_FILE) {
        try { fs.renameSync(this.file, this.file + ".previous"); } catch { /* first rotation */ }
        this.bytes = 0;
      }
      fs.appendFileSync(this.file, payload, { encoding: "utf8", mode: 0o600 });
      this.bytes += Buffer.byteLength(payload);
      this.records += lines.length;
      this.writeError = null;
      return lines.length;
    } catch (err: any) {
      this.writeError = String((err && err.message) || err);
      return 0;
    }
  }
}
