import { hostHeaderValidation, originValidation } from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, isLegacyRequest, legacyStatelessFallback, type AuthInfo } from "@modelcontextprotocol/server";
import express from "express";
import { PaperlessAPI } from "./api/PaperlessAPI";
import type { ApprovalMode } from "./approval";
import type { Profile } from "./profiles";
import { createTokenAuth, type TokenVerdict } from "./httpAuth";
import { createLegacySessions } from "./httpSessions";
import { createServer } from "./server";
import { MAX_FILE_BYTES } from "./tools/utils/fileInput";
import { createUploadLinks } from "./uploadLinks";

/**
 * Largest MCP request body accepted. It also caps files sent as base64 in a
 * tool call (about 3 MB); upload links take larger ones.
 */
export const DEFAULT_MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

/** Whether a `writeHead` argument is a headers object naming an event stream. */
const isEventStreamHeaders = (arg: unknown) =>
  typeof arg === "object" &&
  arg !== null &&
  !Array.isArray(arg) &&
  Object.entries(arg).some(([name, value]) => name.toLowerCase() === "content-type" && String(value).startsWith("text/event-stream"));

/** `subscriptions/listen` streams allowed open at once (none are needed). */
const MAX_SUBSCRIPTIONS = 8;

export type HttpAuthMode =
  /** Each request carries its own Paperless token; it is checked with `verify`. */
  | { verify: (token: string) => Promise<TokenVerdict> }
  /** No authentication: every request acts through this client. Loopback only. */
  | { insecureApi: PaperlessAPI };

export interface HttpAppOptions {
  /** Paperless base URL; per-request clients are built against it. */
  baseUrl: string;
  publicUrl: string | undefined;
  /** The URL clients use for `/mcp`, for upload links. Unset: taken from each request. */
  mcpPublicUrl?: string;
  /** Hostnames accepted in the Host header (DNS-rebinding protection). */
  allowedHosts: string[];
  /** Hostnames accepted in an Origin header; requests without one pass. */
  allowedOrigins: string[];
  auth: HttpAuthMode;
  /** Whether critical actions ask a human first. Defaults to `ask`. */
  approval?: ApprovalMode;
  /** Which tools are registered. Defaults to `full`. */
  profile?: Profile;
  maxRequestBodyBytes?: number;
  /** Largest file an upload link takes. */
  maxUploadBytes?: number;
  /** How long an unused upload link works. */
  uploadLinkTtlMs?: number;
}

export interface HttpApp {
  app: express.Express;
  shutdown: () => Promise<void>;
}

/**
 * The HTTP face of the server: Streamable HTTP on `/mcp`. Every request is
 * checked in this order before any body is read: Host, Origin, then the
 * caller's Paperless token. 2026-era requests are served statelessly, each by
 * its own MCP server and Paperless client. A 2025-era `initialize` opens a
 * session bound to its token, so approval prompts can reach that client; other
 * 2025-era requests without a session id are served statelessly.
 * `PUT /mcp/uploads/:id` takes the file for a one-time upload link; the link
 * itself is the credential there.
 */
export function createHttpApp({
  baseUrl,
  publicUrl,
  mcpPublicUrl,
  allowedHosts,
  allowedOrigins,
  auth,
  approval = "ask",
  profile = "full",
  maxRequestBodyBytes = DEFAULT_MAX_REQUEST_BODY_BYTES,
  maxUploadBytes = MAX_FILE_BYTES,
  uploadLinkTtlMs,
}: HttpAppOptions): HttpApp {
  const uploadLinks = createUploadLinks({ mcpPublicUrl, maxBytes: maxUploadBytes, ttlMs: uploadLinkTtlMs });
  const factory = (authInfo: AuthInfo | undefined) => {
    let api: PaperlessAPI;
    let tokenHash: string | undefined;
    if ("insecureApi" in auth) {
      api = auth.insecureApi;
    } else {
      if (!authInfo) throw new Error("request reached the MCP handler without authentication");
      const hash = authInfo.extra?.tokenHash;
      // Approvals are bound to the caller's token; never serve without it.
      if (typeof hash !== "string") throw new Error("request reached the MCP handler without a token hash");
      api = new PaperlessAPI(baseUrl, authInfo.token);
      tokenHash = hash;
    }
    return createServer(api, publicUrl, {
      fileInput: { mode: "http", createUploadLink: (ctx, send) => uploadLinks.create(tokenHash ?? "", ctx, send) },
      approval,
      tokenHash,
      profile,
    });
  };
  const onerror = (error: Error) => console.error("MCP HTTP error:", error.message);
  const modern = createMcpHandler((ctx) => factory(ctx.authInfo), {
    legacy: "reject",
    maxRequestBodySize: maxRequestBodyBytes,
    maxSubscriptions: MAX_SUBSCRIPTIONS,
    onerror,
  });
  const sessions = createLegacySessions({
    factory,
    stateless: legacyStatelessFallback((ctx) => factory(ctx.authInfo), onerror, { maxRequestBodySize: maxRequestBodyBytes }),
    maxRequestBodySize: maxRequestBodyBytes,
  });
  // One limit everywhere: the adapter answers 413 before either leg sees the
  // request, and every handler and session transport behind it is given the
  // same number, so none falls back to a different SDK default.
  const node = toNodeHandler(
    {
      fetch: async (request, options) =>
        (await isLegacyRequest(request, undefined, { maxRequestBodySize: maxRequestBodyBytes }))
          ? sessions.handle(request, options?.authInfo)
          : modern.fetch(request, options),
    },
    {
      maxRequestBodySize: maxRequestBodyBytes,
      onerror: (error) => console.error("MCP HTTP adapter error:", error.message),
    }
  );

  const app = express();
  app.disable("x-powered-by");
  app.use(hostHeaderValidation(allowedHosts));
  app.use(originValidation(allowedOrigins));
  const guards: express.RequestHandler[] =
    "verify" in auth ? [createTokenAuth({ verify: auth.verify })] : [];
  // No body parser: toNodeHandler reads the body itself, after the guards.
  app.all("/mcp", ...guards, (req, res) => {
    // Send an event stream's headers as soon as they are set: a session's GET
    // stream writes nothing until its first keep-alive (15 s), and clients
    // wait for the headers.
    const writeHead = res.writeHead;
    res.writeHead = ((...args: unknown[]) => {
      const result = Reflect.apply(writeHead, res, args) as express.Response;
      if (args.some(isEventStreamHeaders)) res.flushHeaders();
      return result;
    }) as typeof res.writeHead;
    void node(req, res);
  });

  app.put("/mcp/uploads/:id", uploadLinks.handler);

  return {
    app,
    shutdown: async () => {
      uploadLinks.close();
      await Promise.all([modern.close(), sessions.close()]);
    },
  };
}
