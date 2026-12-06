import {
  isInitializeRequest,
  WebStandardStreamableHTTPServerTransport,
  type AuthInfo,
  type LegacyHttpHandler,
  type McpServer,
} from "@modelcontextprotocol/server";
import { randomUUID, timingSafeEqual } from "node:crypto";

/** Most sessions kept at once; past it the one idle longest is closed. */
export const MAX_SESSIONS = 100;
/** Most sessions one token keeps; past it that token's oldest idle one is closed. */
export const MAX_SESSIONS_PER_TOKEN = 10;
/** Sessions without a request for this long are closed. */
export const SESSION_IDLE_MINUTES = 30;

export interface LegacySessionsOptions {
  /** Builds the server for a new session, from the auth of the request that opened it. */
  factory: (auth: AuthInfo | undefined) => McpServer;
  /** Serves a 2025-era POST that carries no session id and isn't `initialize`. */
  stateless?: LegacyHttpHandler;
  /** Over this many sessions, the idle one unused longest is closed. */
  maxSessions?: number;
  /** Over this many sessions for one token, that token's oldest idle one is closed. */
  maxPerToken?: number;
  /** Sessions unused for this long are closed by the sweep. */
  idleMs?: number;
  /**
   * Largest request body a session's transport reads (Content-Length and
   * streamed size); pass the HTTP app's one limit. Defaults to the SDK's.
   */
  maxRequestBodySize?: number;
}

export interface LegacySessions {
  handle(request: Request, auth: AuthInfo | undefined): Promise<Response>;
  /** Closes every session and stops the idle sweep. */
  close(): Promise<void>;
}

interface Session {
  server: McpServer;
  transport: WebStandardStreamableHTTPServerTransport;
  tokenHash: string;
  lastUsed: number;
  /** POSTs whose response hasn't finished (e.g. a call waiting on an approval prompt). */
  inFlight: number;
}

const SWEEP_INTERVAL_MS = 60_000;

/** The one answer for an unknown id and for another token's id, so ids can't be probed. */
const unknownSession = () => Response.json({ error: "Unknown session" }, { status: 404 });

/** No auth (insecure loopback mode) binds and counts under the empty hash. */
const tokenHashOf = (auth: AuthInfo | undefined): string => {
  const hash = auth?.extra?.tokenHash;
  return typeof hash === "string" ? hash : "";
};

const sameHash = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Counts a request as in flight until its response body is finished, read
 * to the end or cancelled; then stamps the session as used.
 */
function track(session: Session, response: Response): Response {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    session.inFlight--;
    session.lastUsed = Date.now();
  };
  if (!response.body) {
    finish();
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * Sessionful Streamable HTTP for 2025-era clients. Approval prompts reach
 * those clients as server-to-client `elicitation/create` requests, which need
 * a session that lives across requests. Each session is bound to the token
 * (by hash) of the `initialize` that opened it.
 */
export function createLegacySessions({
  factory,
  stateless,
  maxSessions = MAX_SESSIONS,
  maxPerToken = MAX_SESSIONS_PER_TOKEN,
  idleMs = SESSION_IDLE_MINUTES * 60_000,
  maxRequestBodySize,
}: LegacySessionsOptions): LegacySessions {
  // Insertion order is creation order.
  const sessions = new Map<string, Session>();

  /** Removes the session at once and closes its server (and transport). */
  const end = async (id: string) => {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    await session.server.close();
  };

  /**
   * Makes room for `session` and registers it, all in one synchronous step so
   * concurrent initializes can't each count before any registers. Returns the
   * removed sessions, still to be closed, or undefined when every session is
   * busy and the total cap leaves no room.
   */
  const admit = (id: string, session: Session): Session[] | undefined => {
    const live = [...sessions];
    const victims: [string, Session][] = [];
    const evict = (entry: [string, Session]) => {
      victims.push(entry);
      live.splice(live.indexOf(entry), 1);
    };
    let own = live.filter(([, s]) => s.tokenHash === session.tokenHash);
    while (own.length >= maxPerToken) {
      // The token's oldest idle session; only if all are busy, its oldest.
      const pick = own.find(([, s]) => s.inFlight === 0) ?? own[0];
      evict(pick);
      own = own.filter((entry) => entry !== pick);
    }
    while (live.length >= maxSessions) {
      const idle = live.filter(([, s]) => s.inFlight === 0);
      if (idle.length === 0) return undefined;
      evict(idle.reduce((a, b) => (b[1].lastUsed < a[1].lastUsed ? b : a)));
    }
    for (const [victim] of victims) sessions.delete(victim);
    sessions.set(id, session);
    return victims.map(([, victim]) => victim);
  };

  const open = async (request: Request, body: unknown, auth: AuthInfo | undefined, tokenHash: string) => {
    const server = factory(auth);
    let kept = false;
    let refused = false;
    const transport: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      maxRequestBodySize,
      onsessioninitialized: async (id) => {
        const victims = admit(id, session);
        if (!victims) {
          refused = true;
          return;
        }
        kept = true;
        await Promise.all(victims.map((victim) => victim.server.close()));
      },
    });
    // The initialize itself is in flight until its response is out.
    const session: Session = { server, transport, tokenHash, lastUsed: Date.now(), inFlight: 1 };
    // Set before connect, which chains it in front of the server's own hook.
    transport.onclose = () => {
      if (transport.sessionId && sessions.get(transport.sessionId) === session) sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    let response: Response;
    try {
      response = await transport.handleRequest(request, { authInfo: auth, parsedBody: body });
    } finally {
      // Refused before the session was kept (wrong Accept, Content-Type, no room).
      if (!kept) await server.close();
    }
    if (refused) return Response.json({ error: "Too many sessions" }, { status: 503 });
    return kept ? track(session, response) : response;
  };

  const sweep = setInterval(() => {
    const cutoff = Date.now() - idleMs;
    for (const [id, session] of sessions) {
      if (session.inFlight === 0 && session.lastUsed < cutoff) {
        end(id).catch((error: unknown) => console.error("Closing an idle MCP session failed:", error instanceof Error ? error.message : error));
      }
    }
  }, SWEEP_INTERVAL_MS);
  sweep.unref();

  return {
    async handle(request, auth) {
      const tokenHash = tokenHashOf(auth);
      const id = request.headers.get("mcp-session-id");
      if (id !== null) {
        const session = sessions.get(id);
        if (!session || !sameHash(session.tokenHash, tokenHash)) return unknownSession();
        session.lastUsed = Date.now();
        // The standalone GET stream stays open for the session's whole life,
        // so it doesn't count; a call's prompt rides its own POST stream.
        if (request.method !== "POST") return session.transport.handleRequest(request, { authInfo: auth });
        session.inFlight++;
        let response: Response;
        try {
          response = await session.transport.handleRequest(request, { authInfo: auth });
        } catch (error) {
          session.inFlight--;
          throw error;
        }
        return track(session, response);
      }
      if (request.method !== "POST") return unknownSession();
      const body: unknown = await request
        .clone()
        .json()
        .catch(() => undefined);
      if (isInitializeRequest(body)) return open(request, body, auth, tokenHash);
      return stateless ? stateless(request, { authInfo: auth }) : unknownSession();
    },

    async close() {
      clearInterval(sweep);
      await Promise.all([...sessions.keys()].map(end));
    },
  };
}
