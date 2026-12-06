import type { AuthInfo } from "@modelcontextprotocol/server";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { createHash } from "node:crypto";
import { PaperlessAPI } from "./api/PaperlessAPI";

export type TokenVerdict = "valid" | "invalid";

export interface TokenAuthOptions {
  /**
   * Asks Paperless whether a token is good. Resolves "invalid" only when
   * Paperless refuses the token; throws when it can't tell (outage, 5xx, 429).
   */
  verify: (token: string) => Promise<TokenVerdict>;
  /** How long a good token is trusted before Paperless is asked again. */
  cacheTtlMs?: number;
  /** At most this many good tokens are remembered. */
  maxCacheEntries?: number;
  /** At most this many checks run against Paperless at once. */
  maxConcurrentChecks?: number;
}

/** How long one token check may take. */
const VERIFY_DEADLINE_MS = 10_000;

/**
 * Checks a token against Paperless with `GET /api/profile/`, which any
 * authenticated user may read (even one with no permissions), so it doesn't
 * turn away a deliberately restricted agent user.
 */
export function paperlessTokenVerifier(baseUrl: string): (token: string) => Promise<TokenVerdict> {
  return async (token) => {
    try {
      await new PaperlessAPI(baseUrl, token, VERIFY_DEADLINE_MS).request("/profile/");
      return "valid";
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 401 || status === 403) return "invalid";
      throw err;
    }
  };
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

function refuse(res: Response, status: number, challenge: string | undefined, message: string) {
  if (challenge) res.setHeader("WWW-Authenticate", challenge);
  res.status(status).json({ jsonrpc: "2.0", error: { code: -32001, message }, id: null });
}

/**
 * Requires `Authorization: Bearer <paperless-token>` (or Paperless's own
 * `Token <…>` scheme) and sets `req.auth` for the MCP handler. Runs before
 * anything reads the request body.
 */
export function createTokenAuth({
  verify,
  cacheTtlMs = 60_000,
  maxCacheEntries = 1000,
  maxConcurrentChecks = 8,
}: TokenAuthOptions): RequestHandler {
  // Only good tokens are cached, keyed by hash; refusals and failures are not.
  const goodUntil = new Map<string, number>();
  const pending = new Map<string, Promise<TokenVerdict>>();

  const check = (token: string, hash: string): Promise<TokenVerdict> => {
    const expires = goodUntil.get(hash);
    if (expires !== undefined && expires > Date.now()) return Promise.resolve("valid");
    goodUntil.delete(hash);
    const inFlight = pending.get(hash);
    if (inFlight) return inFlight;
    if (pending.size >= maxConcurrentChecks) {
      return Promise.reject(new Error("too many token checks in flight"));
    }
    const verdict = verify(token)
      .then((result) => {
        if (result === "valid") {
          goodUntil.set(hash, Date.now() + cacheTtlMs);
          while (goodUntil.size > maxCacheEntries) {
            goodUntil.delete(goodUntil.keys().next().value!);
          }
        }
        return result;
      })
      .finally(() => pending.delete(hash));
    pending.set(hash, verdict);
    return verdict;
  };

  return (req: Request, res: Response, next: NextFunction) => {
    const match = /^(?:Bearer|Token)\s+(\S+)\s*$/i.exec(req.headers.authorization ?? "");
    if (!match) {
      refuse(
        res,
        401,
        'Bearer realm="paperless-ngx-mcp"',
        "Authentication required: send your Paperless API token as 'Authorization: Bearer <token>'."
      );
      return;
    }
    const token = match[1];
    const hash = hashToken(token);
    check(token, hash).then(
      (verdict) => {
        if (verdict === "invalid") {
          refuse(res, 401, 'Bearer realm="paperless-ngx-mcp", error="invalid_token"', "Paperless did not accept this token.");
          return;
        }
        // The full hash binds approvals to this token (see createApprovalGate).
        const auth: AuthInfo = { token, clientId: hash.slice(0, 12), scopes: [], extra: { tokenHash: hash } };
        (req as Request & { auth?: AuthInfo }).auth = auth;
        next();
      },
      (err: unknown) => {
        console.error("Token check failed:", err instanceof Error ? err.message : err);
        refuse(res, 503, undefined, "Could not check the token with Paperless right now. Retry shortly.");
      }
    );
  };
}
