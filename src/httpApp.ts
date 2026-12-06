import { hostHeaderValidation, originValidation } from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import express from "express";
import { PaperlessAPI } from "./api/PaperlessAPI";
import type { ApprovalMode } from "./approval";
import { createTokenAuth, type TokenVerdict } from "./httpAuth";
import { createServer } from "./server";

/**
 * Largest request body accepted. Over HTTP a file can only travel as base64
 * inside the JSON body, so this also caps uploads (about 3 MB of file).
 */
export const DEFAULT_MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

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
  /** Hostnames accepted in the Host header (DNS-rebinding protection). */
  allowedHosts: string[];
  /** Hostnames accepted in an Origin header; requests without one pass. */
  allowedOrigins: string[];
  auth: HttpAuthMode;
  /** Whether critical actions ask a human first. Defaults to `ask`. */
  approval?: ApprovalMode;
  maxRequestBodyBytes?: number;
}

export interface HttpApp {
  app: express.Express;
  shutdown: () => Promise<void>;
}

/**
 * The HTTP face of the server: stateless Streamable HTTP on `/mcp`. Every
 * request is checked in this order before any body is read: Host, Origin,
 * then the caller's Paperless token. Each request gets its own MCP server and
 * Paperless client, so no state is shared between callers.
 */
export function createHttpApp({
  baseUrl,
  publicUrl,
  allowedHosts,
  allowedOrigins,
  auth,
  approval = "ask",
  maxRequestBodyBytes = DEFAULT_MAX_REQUEST_BODY_BYTES,
}: HttpAppOptions): HttpApp {
  const handler = createMcpHandler(
    (ctx) => {
      let api: PaperlessAPI;
      let tokenHash: string | undefined;
      if ("insecureApi" in auth) {
        api = auth.insecureApi;
      } else {
        if (!ctx.authInfo) throw new Error("request reached the MCP handler without authentication");
        const hash = ctx.authInfo.extra?.tokenHash;
        // Approvals are bound to the caller's token; never serve without it.
        if (typeof hash !== "string") throw new Error("request reached the MCP handler without a token hash");
        api = new PaperlessAPI(baseUrl, ctx.authInfo.token);
        tokenHash = hash;
      }
      return createServer(api, publicUrl, { fileInput: { mode: "http" }, approval, tokenHash });
    },
    {
      maxRequestBodySize: maxRequestBodyBytes,
      maxSubscriptions: MAX_SUBSCRIPTIONS,
      onerror: (error) => console.error("MCP HTTP error:", error.message),
    }
  );
  const node = toNodeHandler(handler, {
    maxRequestBodySize: maxRequestBodyBytes,
    onerror: (error) => console.error("MCP HTTP adapter error:", error.message),
  });

  const app = express();
  app.disable("x-powered-by");
  app.use(hostHeaderValidation(allowedHosts));
  app.use(originValidation(allowedOrigins));
  const guards: express.RequestHandler[] =
    "verify" in auth ? [createTokenAuth({ verify: auth.verify })] : [];
  // No body parser: toNodeHandler reads the body itself, after the guards.
  app.all("/mcp", ...guards, (req, res) => {
    void node(req, res);
  });

  return {
    app,
    shutdown: () => handler.close(),
  };
}
