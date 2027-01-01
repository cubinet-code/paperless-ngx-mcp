import type { CallToolResult, ServerContext } from "@modelcontextprotocol/server";
import type { Request, RequestHandler } from "express";
import { randomBytes } from "node:crypto";
import { scrubCredentials } from "./api/utils";
import type { SendFile } from "./tools/utils/fileInput";

/** Most unused links one token may hold. */
export const MAX_LINKS_PER_TOKEN = 20;
/** How long an unused link works. */
const LINK_TTL_MS = 10 * 60_000;
/** What a client should wait after a 503. */
const RETRY_AFTER_SECONDS = 5;

export interface UploadLinksOptions {
  /** The URL clients use for `/mcp`. Unset: taken from the request that asks for a link. */
  mcpPublicUrl?: string;
  /** Largest file, and the most file bytes held in memory at once across uploads. */
  maxBytes: number;
  ttlMs?: number;
}

export interface UploadLinks {
  /** Makes a link that passes the one file sent to it to `send`. `owner` is the caller's token hash. */
  create(owner: string, ctx: ServerContext, send: SendFile): CallToolResult;
  /** Serves `PUT <mcp>/uploads/:id`. The link is the credential, so no token is asked for. */
  handler: RequestHandler<{ id: string }>;
  close(): void;
}

interface Link {
  owner: string;
  send: SendFile;
  expiry: NodeJS.Timeout;
}

/**
 * The `/mcp` URL as the client reached it. The Host header has passed the
 * allowlist by now; a made-up X-Forwarded-Proto only affects the caller's own
 * link.
 */
function requestedMcpUrl(ctx: ServerContext): string {
  const req = ctx.http?.req;
  if (!req) throw new Error("Upload links need an HTTP request.");
  const forwarded = req.headers.get("x-forwarded-proto")?.split(",")[0].trim().toLowerCase();
  const scheme = forwarded === "https" ? "https" : "http";
  const host = req.headers.get("host") ?? new URL(req.url).host;
  return `${new URL(`${scheme}://${host}`).origin}/mcp`;
}

/** Reads a body of exactly `size` bytes (Node enforces Content-Length) without a second copy. */
async function readBody(req: Request, size: number): Promise<Buffer> {
  const body = Buffer.alloc(size);
  let offset = 0;
  for await (const chunk of req) offset += (chunk as Buffer).copy(body, offset);
  if (offset !== size) throw new Error("The upload ended early.");
  return body;
}

/**
 * One-time upload links: a tool call over HTTP can't carry a normal file (the
 * model would have to write it out as base64), so the tool hands out a link
 * and the client sends the file there itself, e.g. with curl. What happens to
 * the file is fixed when the link is made.
 */
export function createUploadLinks({ mcpPublicUrl, maxBytes, ttlMs = LINK_TTL_MS }: UploadLinksOptions): UploadLinks {
  const links = new Map<string, Link>();
  let bytesInMemory = 0;

  const remove = (id: string) => {
    clearTimeout(links.get(id)?.expiry);
    links.delete(id);
  };

  return {
    create(owner, ctx, send) {
      if ([...links.values()].filter((link) => link.owner === owner).length >= MAX_LINKS_PER_TOKEN) {
        throw new Error(
          `There are already ${MAX_LINKS_PER_TOKEN} unused upload links. Use them first, or wait until they expire (${ttlMs / 60_000} minutes after they were made).`
        );
      }
      const base = (mcpPublicUrl ?? requestedMcpUrl(ctx)).replace(/\/+$/, "");
      const id = randomBytes(16).toString("base64url");
      const expiry = setTimeout(() => links.delete(id), ttlMs);
      expiry.unref();
      links.set(id, { owner, send, expiry });
      const url = `${base}/uploads/${id}`;
      const result = {
        upload_url: url,
        expires_at: new Date(Date.now() + ttlMs).toISOString(),
        command: `curl --fail-with-body --retry 5 -T "<path to the file>" "${url}"`,
        message:
          "Nothing is uploaded yet. Send the file to upload_url with an HTTP PUT, e.g. by running the command on the machine that has the file. The response is this tool's normal result. The link works once and needs no token, so don't share it.",
      };
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },

    async handler(req, res) {
      const { id } = req.params;
      const link = links.get(id);
      const refuse = (status: number, error: string) => void res.status(status).json({ error });
      if (!link) return refuse(404, "This upload link doesn't exist, has expired or was already used. Call the tool again for a new one.");

      // These leave the link usable.
      const size = Number(req.headers["content-length"] ?? NaN);
      if (Number.isNaN(size)) return refuse(411, "Send the file with a Content-Length header.");
      if (size === 0) return refuse(400, "The file is empty.");
      if (size > maxBytes) return refuse(413, `The file is larger than ${maxBytes / (1024 * 1024)} MiB, the most this server accepts.`);
      if (bytesInMemory + size > maxBytes) {
        res.setHeader("Retry-After", String(RETRY_AFTER_SECONDS));
        return refuse(503, "Other uploads are in progress. Try this link again in a few seconds.");
      }

      remove(id);
      bytesInMemory += size;
      try {
        let file: Buffer;
        try {
          file = await readBody(req, size);
        } catch {
          // The client is gone; nobody reads an answer.
          res.destroy();
          return;
        }
        res.json(JSON.parse(await link.send(file)));
      } catch (err) {
        // 422: curl --retry would repeat a 5xx, and the link is used up.
        refuse(422, scrubCredentials(err instanceof Error ? err.message : String(err)));
      } finally {
        bytesInMemory -= size;
      }
    },

    close() {
      for (const id of [...links.keys()]) remove(id);
    },
  };
}
