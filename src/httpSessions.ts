import {
  isInitializeRequest,
  WebStandardStreamableHTTPServerTransport,
  type AuthInfo,
  type LegacyHttpHandler,
  type McpServer,
} from "@modelcontextprotocol/server";
import { randomUUID, timingSafeEqual } from "node:crypto";

export interface LegacySessionsOptions {
  /** Builds the server for a new session, from the auth of the request that opened it. */
  factory: (auth: AuthInfo | undefined) => McpServer;
  /** Serves a 2025-era POST that carries no session id and isn't `initialize`. */
  stateless?: LegacyHttpHandler;
  /** Over this many sessions, the one idle longest is closed. */
  maxSessions?: number;
  /** Over this many sessions for one token, that token's oldest is closed. */
  maxPerToken?: number;
  /** Sessions unused for this long are closed by the sweep. */
  idleMs?: number;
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
 * Sessionful Streamable HTTP for 2025-era clients. Approval prompts reach
 * those clients as server-to-client `elicitation/create` requests, which need
 * a session that lives across requests. Each session is bound to the token
 * (by hash) of the `initialize` that opened it.
 */
export function createLegacySessions({
  factory,
  stateless,
  maxSessions = 100,
  maxPerToken = 10,
  idleMs = 30 * 60_000,
}: LegacySessionsOptions): LegacySessions {
  // Insertion order is creation order.
  const sessions = new Map<string, Session>();

  // Every way out (evict, sweep, DELETE, shutdown) ends in the transport's
  // onclose, which removes the session from the map.
  const end = (id: string) => sessions.get(id)?.server.close() ?? Promise.resolve();

  const makeRoom = async (tokenHash: string) => {
    const own = [...sessions].filter(([, s]) => s.tokenHash === tokenHash);
    if (own.length >= maxPerToken) await end(own[0][0]);
    if (sessions.size >= maxSessions) {
      const [idleOldest] = [...sessions].reduce((a, b) => (b[1].lastUsed < a[1].lastUsed ? b : a));
      await end(idleOldest);
    }
  };

  const open = async (request: Request, body: unknown, auth: AuthInfo | undefined, tokenHash: string) => {
    const server = factory(auth);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: async (id) => {
        await makeRoom(tokenHash);
        sessions.set(id, { server, transport, tokenHash, lastUsed: Date.now() });
      },
    });
    // Set before connect, which chains it in front of the server's own hook.
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    try {
      return await transport.handleRequest(request, { authInfo: auth, parsedBody: body });
    } finally {
      // Refused before the session was kept (wrong Accept, Content-Type…).
      if (!transport.sessionId || !sessions.has(transport.sessionId)) await server.close();
    }
  };

  const sweep = setInterval(() => {
    const cutoff = Date.now() - idleMs;
    for (const [id, session] of sessions) {
      if (session.lastUsed < cutoff) {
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
        return session.transport.handleRequest(request, { authInfo: auth });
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
