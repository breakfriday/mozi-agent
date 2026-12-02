import Busboy from "busboy";
import type { DeviceLinkUploadedFile } from "../../../../shared/device-link";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";

/** Multipart uploads only; never exposes the workspace as a static directory. */
export class DeviceLinkUploadService {
  private active = 0;
  constructor(
    readonly directory: string,
    readonly maxBytes = 100 * 1024 * 1024,
    private readonly onSaved?: (file: DeviceLinkUploadedFile) => void,
  ) {}

  handleRequest(req: IncomingMessage, res: ServerResponse): boolean {
    if ((req.url ?? "").split("?")[0] !== "/upload") return false;
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      this.reply(res, 405, { error: "METHOD_NOT_ALLOWED" });
      return true;
    }
    if (this.active >= 4) {
      this.reply(res, 429, { error: "TOO_MANY_UPLOADS" });
      return true;
    }
    this.active++;
    void this.receive(req, res).finally(() => { this.active--; });
    return true;
  }

  private reply(res: ServerResponse, status: number, body: object): void {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  }

  private async receive(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const id = randomUUID();
    const temp = path.join(this.directory, `.${id}.part`);
    let committed = false;
    let status = 400;
    let writeTask: Promise<void> | undefined;
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    const timer = setTimeout(onAbort, 120_000);
    req.once("aborted", onAbort);
    res.once("close", onAbort);
    try {
      const parser = Busboy({ headers: req.headers, defParamCharset: "utf8", limits: {
        fileSize: this.maxBytes, files: 1, fields: 0, parts: 2,
      } });
      let invalid = false;
      let tooLarge = false;
      let count = 0;
      let name = "file";
      let size = 0;
      let mime = "application/octet-stream";
      parser.on("filesLimit", () => { invalid = true; });
      parser.on("fieldsLimit", () => { invalid = true; });
      parser.on("partsLimit", () => { invalid = true; });
      status = 500;
      await mkdir(this.directory, { recursive: true });
      status = 400;
      parser.on("file", (field, stream, info) => {
        count++;
        if (field !== "file" || !info.filename) {
          invalid = true;
          stream.resume();
          return;
        }
        // Client-controlled names never become directories or overwrite existing files.
        name = path.basename(info.filename.replace(/\\/g, "/"))
          // eslint-disable-next-line no-control-regex -- sanitize untrusted filenames
          .replace(/[\x00-\x1f\x7f<>:"|?*]/g, "_").slice(0, 100) || "file";
        mime = info.mimeType;
        stream.on("limit", () => { tooLarge = true; });
        stream.on("data", (chunk: Buffer) => { size += chunk.length; });
        writeTask = pipeline(stream, createWriteStream(temp, { flags: "wx", mode: 0o600 }), { signal: abort.signal });
        // Attach immediately: disk errors can precede completion of the HTTP body.
        void writeTask.catch(() => { abort.abort(); });
      });
      await pipeline(req, parser, { signal: abort.signal });
      await writeTask;
      if (tooLarge) {
        this.reply(res, 413, { error: "FILE_TOO_LARGE", maxBytes: this.maxBytes });
        return;
      }
      if (invalid || count !== 1 || !writeTask) {
        this.reply(res, 400, { error: "EXPECTED_ONE_FILE_FIELD" });
        return;
      }
      status = 500;
      const storedName = `${id}_${name}`;
      await rename(temp, path.join(this.directory, storedName));
      committed = true;
      // UI notification failure must not turn a committed upload into an HTTP failure.
      try {
        this.onSaved?.({ id, name, size, mime, savedPath: path.resolve(this.directory, storedName),
          timestamp: Date.now(), remoteAddress: req.socket.remoteAddress ?? "unknown" });
      } catch (error) { console.error("Upload notification failed", error); }
      this.reply(res, 201, { ok: true, id, name, storedName, size, mime });
    } catch {
      this.reply(res, status, { error: status === 500 ? "UPLOAD_STORAGE_ERROR" : "UPLOAD_FAILED" });
    } finally {
      clearTimeout(timer);
      req.off("aborted", onAbort);
      res.off("close", onAbort);
      await writeTask?.catch(() => {});
      if (!committed) await rm(temp, { force: true }).catch(() => {});
    }
  }
}
