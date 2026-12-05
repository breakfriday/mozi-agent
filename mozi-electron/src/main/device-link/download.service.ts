import { randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";

export interface SharedFileTicket {
  readonly id: string;
  readonly token: string;
  readonly filePath: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly createdAt: number;
  readonly expiresAt: number;
}

const DEFAULT_TTL_MS = 30 * 60 * 1000;

const EXT_MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".heic": "image/heic",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

export function guessDownloadMime(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  return EXT_MIME_MAP[ext] ?? "application/octet-stream";
}

/** Token-gated single-file download service; never exposes arbitrary filesystem paths. */
export class DeviceLinkDownloadService {
  private readonly tickets = new Map<string, SharedFileTicket>();
  private cleanupTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly defaultTtlMs = DEFAULT_TTL_MS) {
    this.cleanupTimer = setInterval(() => this.pruneExpired(), 60_000);
    this.cleanupTimer.unref?.();
  }

  async registerFile(
    rawFilePath: string,
    options?: { name?: string; mime?: string; ttlMs?: number },
  ): Promise<SharedFileTicket> {
    const filePath = path.resolve(rawFilePath);
    const info = await stat(filePath);
    if (!info.isFile()) {
      throw new Error("仅支持投送普通文件");
    }

    const now = Date.now();
    const token = randomBytes(24).toString("hex");
    const name = options?.name?.trim() || path.basename(filePath);
    const ticket: SharedFileTicket = {
      id: `dl_${now}_${randomUUID().slice(0, 8)}`,
      token,
      filePath,
      name,
      mime: options?.mime?.trim() || guessDownloadMime(name),
      size: info.size,
      createdAt: now,
      expiresAt: now + (options?.ttlMs ?? this.defaultTtlMs),
    };
    this.tickets.set(token, ticket);
    return ticket;
  }

  getTicketById(id: string): SharedFileTicket | undefined {
    for (const ticket of this.tickets.values()) {
      if (ticket.id === id) return ticket;
    }
    return undefined;
  }

  revokeById(id: string): void {
    for (const [token, ticket] of this.tickets) {
      if (ticket.id === id) {
        this.tickets.delete(token);
      }
    }
  }

  clear(): void {
    this.tickets.clear();
  }

  dispose(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
    this.tickets.clear();
  }

  handleRequest(req: IncomingMessage, res: ServerResponse): boolean {
    const pathname = (req.url ?? "").split("?", 1)[0]?.split("#", 1)[0] ?? "";
    if (!pathname.startsWith("/download/")) return false;

    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      this.replyJson(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED" });
      return true;
    }

    const rawToken = pathname.slice("/download/".length).trim();
    if (!rawToken || rawToken.includes("/")) {
      this.replyJson(res, 404, { ok: false, error: "DOWNLOAD_NOT_FOUND" });
      return true;
    }

    const ticket = this.tickets.get(rawToken);
    if (!ticket || Date.now() > ticket.expiresAt) {
      if (ticket) this.tickets.delete(rawToken);
      this.replyJson(res, 404, { ok: false, error: "DOWNLOAD_EXPIRED_OR_NOT_FOUND" });
      return true;
    }

    void this.serveFile(req, res, ticket, method === "HEAD");
    return true;
  }

  private async serveFile(
    req: IncomingMessage,
    res: ServerResponse,
    ticket: SharedFileTicket,
    headOnly: boolean,
  ): Promise<void> {
    try {
      const info = await stat(ticket.filePath);
      if (!info.isFile()) {
        this.replyJson(res, 404, { ok: false, error: "FILE_UNAVAILABLE" });
        return;
      }

      const total = info.size;
      const encodedName = encodeURIComponent(ticket.name);
      const headers: Record<string, string | number> = {
        "Content-Type": ticket.mime,
        "Content-Disposition": `attachment; filename*=UTF-8''${encodedName}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
      };

      let start = 0;
      let end = total > 0 ? total - 1 : 0;
      let statusCode = 200;

      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        if (total === 0) {
          res.writeHead(416, { "Content-Range": "bytes */0" });
          res.end();
          return;
        }
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (!match || (!match[1] && !match[2])) {
          res.writeHead(416, { "Content-Range": `bytes */${total}` });
          res.end();
          return;
        }
        if (match[1] && match[2]) {
          start = Number.parseInt(match[1], 10);
          end = Number.parseInt(match[2], 10);
        } else if (match[1]) {
          start = Number.parseInt(match[1], 10);
          end = total - 1;
        } else {
          const suffixLen = Number.parseInt(match[2], 10);
          start = Math.max(0, total - suffixLen);
          end = total - 1;
        }

        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          start < 0 ||
          start > end ||
          end >= total
        ) {
          res.writeHead(416, { "Content-Range": `bytes */${total}` });
          res.end();
          return;
        }

        statusCode = 206;
        headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
      }

      const contentLength = total === 0 ? 0 : end - start + 1;
      headers["Content-Length"] = contentLength;
      res.writeHead(statusCode, headers);

      if (headOnly || contentLength === 0) {
        res.end();
        return;
      }

      const stream = createReadStream(ticket.filePath, { start, end });
      await pipeline(stream, res);
    } catch {
      if (!res.headersSent) {
        this.replyJson(res, 404, { ok: false, error: "FILE_UNAVAILABLE" });
      } else if (!res.destroyed) {
        res.destroy();
      }
    }
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [token, ticket] of this.tickets) {
      if (now > ticket.expiresAt) {
        this.tickets.delete(token);
      }
    }
  }

  private replyJson(res: ServerResponse, status: number, body: object): void {
    if (res.destroyed || res.writableEnded) return;
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(payload.byteLength),
    });
    res.end(payload);
  }
}
