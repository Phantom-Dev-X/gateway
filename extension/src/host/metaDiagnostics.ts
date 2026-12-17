import * as fs from "fs/promises";
import * as path from "path";
import type { MetaDiagnostic } from "../gateway/meta";

/** Metadata only. No reply bodies, tool arguments/results, paths, IDs or tokens. */
export class MetaDiagnosticLog {
  private queue: Promise<void> = Promise.resolve();
  readonly file: string;
  constructor(directory: string) { this.file = path.join(directory, "meta-diagnostics.jsonl"); }
  record(entry: MetaDiagnostic): void {
    const data: Record<string, unknown> = { time: new Date().toISOString(), version: "0.16.45" };
    const events = ["reply", "bridge_error", "tool_error"];
    const outcomes = ["accepted", "invalid", "error", "rejected"];
    if (!events.includes(entry.event) || !outcomes.includes(entry.outcome)) return;
    data.event = entry.event; data.outcome = entry.outcome;
    if (Number.isSafeInteger(entry.bytes) && (entry.bytes as number) >= 0) data.bytes = entry.bytes;
    if (typeof entry.digest === "string" && /^[a-f0-9]{64}$/.test(entry.digest)) data.sha256Trimmed = entry.digest;
    if (typeof entry.json === "boolean") data.json = entry.json;
    if (["object", "array", "null", "string", "number", "boolean"].includes(entry.shape || "")) data.shape = entry.shape;
    if (["complete", "needs_results", "other_or_missing"].includes(entry.status || "")) data.status = entry.status;
    if (Number.isSafeInteger(entry.actions) && (entry.actions as number) >= 0) data.actionCount = entry.actions;
    const kinds = ["array", "null", "object", "string", "number", "boolean", "undefined"];
    if (kinds.includes(entry.actionKind || "")) data.actionKind = entry.actionKind;
    if (kinds.includes(entry.answerKind || "")) data.answerKind = entry.answerKind;
    if (["network_error", "cancelled", "http_error", "invalid_bridge_reply", "user_rejected", "tool_failed", "invalid_json", "unavailable_action", "invalid_parameters", "invalid_envelope", "other_validation", "not_found", "permission_error", "editor_conflict"].includes(entry.code || "")) data.code = entry.code;
    if (["read_file", "write_file", "edit_file", "list_files", "run_command", "get_problems", "other"].includes(entry.tool || "")) data.tool = entry.tool;
    if (Number.isInteger(entry.httpStatus) && (entry.httpStatus as number) >= 100 && (entry.httpStatus as number) <= 599) data.httpStatus = entry.httpStatus;
    const line = JSON.stringify(data) + "\n";
    this.queue = this.queue.then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const size = await fs.stat(this.file).then(s => s.size).catch(() => 0);
      if (size + Buffer.byteLength(line) > 1_000_000) {
        await fs.rename(this.file, this.file + ".previous").catch(() => undefined);
      }
      await fs.appendFile(this.file, line, "utf8");
    }).catch(() => undefined);
  }
  async ensure(): Promise<string> {
    await this.queue;
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.appendFile(this.file, "", "utf8");
    return this.file;
  }
}
