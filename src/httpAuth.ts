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
  /** How long a refused token is refused without asking Paperless again. */
  badCacheTtlMs?: number;
  /** At most this many refused tokens are remembered (apart from the good ones). */
  maxBadCacheEntries?: number;
  /** At most this many checks run against Paperless at once. */
  maxConcurrentChecks?: number;
  /** At most this many further checks wait their turn; past that, 503. */
  maxQueuedChecks?: number;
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

/** Thrown when every check slot and every waiting place is taken. */
class ChecksBusyError extends Error {}
/** Rejects a waiting check whose every client has gone. */
class NobodyWaitingError extends Error {}

/** One token check, running or waiting; requests for the same token share it. */
interface Check {
  token: string;
  hash: string;
  promise: Promise<TokenVerdict>;
  resolve: (verdict: TokenVerdict) => void;
  reject: (error: Error) => void;
  /** Requests still waiting for this check's answer. */
  waiting: number;
  started: boolean;
}

/** Puts `key` in a map bounded at `max`, dropping the oldest entries. */
function remember(map: Map<string, number>, key: string, until: number, max: number) {
  map.delete(key);
  map.set(key, until);
  while (map.size > max) map.delete(map.keys().next().value!);
}

/**
 * Requires `Authorization: Bearer <paperless-token>` (or Paperless's own
 * `Token <…>` scheme) and sets `req.auth` for the MCP handler. Runs before
 * anything reads the request body.
 *
 * Paperless sees at most `maxConcurrentChecks` checks at once; up to
 * `maxQueuedChecks` more wait in arrival order, and past that a request gets
 * 503. Good and refused tokens are remembered by hash in separate maps, so a
 * flood of bad tokens never pushes a good one out.
 */
export function createTokenAuth({
  verify,
  cacheTtlMs = 60_000,
  maxCacheEntries = 1000,
  badCacheTtlMs = 30_000,
  maxBadCacheEntries = 1000,
  maxConcurrentChecks = 8,
  maxQueuedChecks = 64,
}: TokenAuthOptions): RequestHandler {
  const goodUntil = new Map<string, number>();
  const badUntil = new Map<string, number>();
  /** Checks running or waiting, by token hash. */
  const checks = new Map<string, Check>();
  const queue: Check[] = [];
  let running = 0;
  /** Upstream statuses already logged: each is logged once, not per request. */
  const loggedStatuses = new Set<number>();

  const start = (check: Check) => {
    check.started = true;
    running++;
    verify(check.token)
      .then((verdict) => {
        if (verdict === "valid") {
          badUntil.delete(check.hash);
          remember(goodUntil, check.hash, Date.now() + cacheTtlMs, maxCacheEntries);
        } else {
          remember(badUntil, check.hash, Date.now() + badCacheTtlMs, maxBadCacheEntries);
        }
        return verdict;
      })
      .then(check.resolve, check.reject)
      .finally(() => {
        checks.delete(check.hash);
        running--;
        const next = queue.shift();
        if (next) start(next);
      });
  };

  /** The answer for `token`, from a cache or a (shared) check. */
  const join = (token: string, hash: string): Check | TokenVerdict => {
    const now = Date.now();
    const good = goodUntil.get(hash);
    if (good !== undefined && good > now) return "valid";
    const bad = badUntil.get(hash);
    if (bad !== undefined && bad > now) return "invalid";
    goodUntil.delete(hash);
    badUntil.delete(hash);
    let check = checks.get(hash);
    if (!check) {
      if (running >= maxConcurrentChecks && queue.length >= maxQueuedChecks) {
        throw new ChecksBusyError("too many token checks in flight");
      }
      let resolve!: Check["resolve"];
      let reject!: Check["reject"];
      const promise = new Promise<TokenVerdict>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      check = { token, hash, promise, resolve, reject, waiting: 0, started: false };
      checks.set(hash, check);
      if (running < maxConcurrentChecks) start(check);
      else queue.push(check);
    }
    check.waiting++;
    return check;
  };

  /** A request stopped waiting; a check nobody waits for gives up its place in the queue. */
  const leave = (check: Check) => {
    check.waiting--;
    if (check.waiting > 0 || check.started) return;
    queue.splice(queue.indexOf(check), 1);
    checks.delete(check.hash);
    check.reject(new NobodyWaitingError("client left"));
  };

  const failed = (err: unknown) => {
    if (err instanceof NobodyWaitingError || err instanceof ChecksBusyError) return;
    const status = (err as { status?: number }).status;
    if (typeof status === "number") {
      // Only the status and a fixed hint: Paperless's text could echo anything.
      if (loggedStatuses.has(status)) return;
      loggedStatuses.add(status);
      console.error(
        status === 400
          ? "Paperless answered 400 to the token check; if PAPERLESS_URL uses an internal host name, add it to Paperless's PAPERLESS_ALLOWED_HOSTS."
          : `Paperless answered ${status} to the token check; clients get 503 until it accepts token checks again.`
      );
      return;
    }
    console.error("Token check failed:", err instanceof Error ? err.message : err);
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
    const unavailable = () =>
      refuse(res, 503, undefined, "Could not check the token with Paperless right now. Retry shortly.");

    let answer: Check | TokenVerdict;
    try {
      answer = join(token, hash);
    } catch (err) {
      failed(err);
      unavailable();
      return;
    }
    let verdict: Promise<TokenVerdict>;
    if (typeof answer === "string") {
      verdict = Promise.resolve(answer);
    } else {
      const check = answer;
      let settled = false;
      // A client that disconnects while its check waits frees the place.
      const onClose = () => {
        if (!settled) leave(check);
      };
      res.once("close", onClose);
      verdict = check.promise.finally(() => {
        settled = true;
        res.off("close", onClose);
      });
    }
    verdict.then(
      (result) => {
        if (result === "invalid") {
          refuse(res, 401, 'Bearer realm="paperless-ngx-mcp", error="invalid_token"', "Paperless did not accept this token.");
          return;
        }
        // The full hash binds approvals to this token (see createApprovalGate).
        const auth: AuthInfo = { token, clientId: hash.slice(0, 12), scopes: [], extra: { tokenHash: hash } };
        (req as Request & { auth?: AuthInfo }).auth = auth;
        next();
      },
      (err: unknown) => {
        if (err instanceof NobodyWaitingError) return;
        failed(err);
        unavailable();
      }
    );
  };
}
