#!/usr/bin/env node
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { PaperlessAPI } from "./api/PaperlessAPI";
import { parseApprovalMode, type ApprovalMode } from "./approval";
import { createHttpApp } from "./httpApp";
import { paperlessTokenVerifier } from "./httpAuth";
import { MAX_SESSIONS, MAX_SESSIONS_PER_TOKEN, SESSION_IDLE_MINUTES } from "./httpSessions";
import { parseProfile, type Profile } from "./profiles";
import { createServer } from "./server";
import { isPrivateNetworkHost } from "./tools/utils/hostAddress";

const {
  values: {
    baseUrl,
    token,
    http: useHttp,
    port,
    host,
    allowedHosts,
    allowedOrigins,
    insecureNoAuth,
    allowInsecureHttp,
    publicUrl,
    mcpPublicUrl,
    fileRoot,
    approval,
    profile,
    maxSessions,
    sessionIdleMinutes,
  },
} = parseArgs({
  options: {
    baseUrl: { type: "string" },
    token: { type: "string" },
    http: { type: "boolean", default: false },
    port: { type: "string" },
    host: { type: "string" },
    allowedHosts: { type: "string" },
    allowedOrigins: { type: "string" },
    insecureNoAuth: { type: "boolean", default: false },
    allowInsecureHttp: { type: "boolean", default: false },
    publicUrl: { type: "string", default: "" },
    mcpPublicUrl: { type: "string" },
    fileRoot: { type: "string" },
    approval: { type: "string" },
    profile: { type: "string" },
    // Accepted so existing command lines keep parsing; the HTTP session limits are fixed (httpSessions.ts), so these are ignored.
    maxSessions: { type: "string" },
    sessionIdleMinutes: { type: "string" },
  },
  allowPositionals: true,
});

/** Largest stdio message: a 100 MiB file as base64 plus the JSON around it. */
const STDIO_MAX_MESSAGE_BYTES = 160 * 1024 * 1024;
const LOOPBACK_NAMES = ["localhost", "127.0.0.1", "[::1]"];
const LOOPBACK_BINDS = new Set(["localhost", "127.0.0.1", "::1"]);
/** Hosts a cleartext Paperless URL may name without opting in (URL hostnames keep IPv6 brackets). */
const LOOPBACK_URL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

const fail = (...lines: string[]): never => {
  for (const line of lines) console.error(line);
  process.exit(1);
};

const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

const resolvedBaseUrl = baseUrl || process.env.PAPERLESS_URL;
const resolvedToken = token || process.env.PAPERLESS_API_KEY;
const resolvedPublicUrl =
  publicUrl || process.env.PAPERLESS_PUBLIC_URL || resolvedBaseUrl;
const resolvedPort = port ? parseInt(port, 10) : 3000;
const resolvedHost = host || process.env.PAPERLESS_MCP_HOST || "127.0.0.1";
const resolvedFileRoot = fileRoot || process.env.PAPERLESS_FILE_ROOT || undefined;
let resolvedApproval: ApprovalMode = "ask";
try {
  resolvedApproval = parseApprovalMode(approval || process.env.PAPERLESS_APPROVAL || undefined);
} catch (err) {
  fail((err as Error).message);
}
let resolvedProfile: Profile = "full";
try {
  resolvedProfile = parseProfile(profile || process.env.PAPERLESS_PROFILE || undefined);
} catch (err) {
  fail((err as Error).message);
}

if (!resolvedBaseUrl) {
  fail(
    "Usage: paperless-ngx-mcp --baseUrl <url> [--http] [--port <port>] [--host <address>] [--fileRoot <dir>] [--profile read|organize|full] [--allowInsecureHttp]",
    "Set PAPERLESS_URL, and for stdio mode PAPERLESS_API_KEY, in the environment."
  );
}

// Every Paperless call carries a token. A cleartext URL is fine for this
// machine, works with a warning for a host that by its form is on a private
// network (as LAN and in-cluster installs always have), and needs the
// operator's opt-in for any host that may be public.
const insecureHttpAllowed =
  allowInsecureHttp || (process.env.PAPERLESS_ALLOW_INSECURE_HTTP ?? "").toLowerCase() === "true";
if (!insecureHttpAllowed) {
  let parsed: URL | undefined;
  try {
    parsed = new URL(resolvedBaseUrl!);
  } catch {
    // Not a URL: the first Paperless call reports it.
  }
  if (parsed?.protocol === "http:" && !LOOPBACK_URL_HOSTS.has(parsed.hostname)) {
    const host = parsed.hostname;
    if (!isPrivateNetworkHost(host)) {
      fail(
        `PAPERLESS_URL uses http:// to ${host}, which may be a public host, so your Paperless token would travel unencrypted. Use https://. Without a setting, http:// is only accepted for localhost, private and Tailscale IP addresses, single-label host names (e.g. a Kubernetes service "paperless") and names ending in .local, .lan, .internal or .home.arpa. If this host is on a network you trust, set PAPERLESS_ALLOW_INSECURE_HTTP=true (or --allowInsecureHttp; in Claude Desktop the extension's "Allow insecure HTTP" setting).`
      );
    }
    console.error(
      `Warning: PAPERLESS_URL uses http:// to ${host}, a private-network host, so your Paperless token travels unencrypted on that network. Use https:// if others can watch that traffic. Set PAPERLESS_ALLOW_INSECURE_HTTP=true to accept this and hide the warning.`
    );
  }
}

if (maxSessions || sessionIdleMinutes || process.env.PAPERLESS_MAX_SESSIONS || process.env.PAPERLESS_SESSION_IDLE_MINUTES) {
  console.error(
    `Note: --maxSessions / --sessionIdleMinutes (PAPERLESS_MAX_SESSIONS / PAPERLESS_SESSION_IDLE_MINUTES) are ignored: HTTP session limits are fixed (${MAX_SESSIONS_PER_TOKEN} per token, ${MAX_SESSIONS} in all, ended after ${SESSION_IDLE_MINUTES} idle minutes).`
  );
}

function checkedFileRoot(dir: string): string {
  const resolved = path.resolve(dir);
  let isDir = false;
  try {
    isDir = statSync(resolved).isDirectory();
  } catch {
    // reported below
  }
  if (!isDir) {
    fail(`PAPERLESS_FILE_ROOT / --fileRoot '${dir}' is not a folder this server can read.`);
  }
  return resolved;
}

/** The URL clients use for this server's `/mcp`, if the operator set one. */
function checkedMcpPublicUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || !/^https?:$/.test(url.protocol) || url.search || url.hash || url.username || url.password) {
    fail(
      `PAPERLESS_MCP_PUBLIC_URL / --mcpPublicUrl must be the http(s) URL clients use for this server, e.g. https://example.com/mcp, not '${value}'.`
    );
  }
  return url!.href;
}

function startHttp() {
  const loopbackBind = LOOPBACK_BINDS.has(resolvedHost);
  const extraHosts = list(allowedHosts || process.env.PAPERLESS_MCP_ALLOWED_HOSTS);
  const extraOrigins = list(allowedOrigins || process.env.PAPERLESS_MCP_ALLOWED_ORIGINS);
  let auth: Parameters<typeof createHttpApp>[0]["auth"];
  if (insecureNoAuth) {
    if (!loopbackBind) {
      fail(
        `--insecureNoAuth only works with a loopback address (127.0.0.1, ::1, localhost), not '${resolvedHost}'.`,
        "Without authentication, anyone who can reach the port would act with your Paperless token."
      );
    }
    if (extraHosts.length || extraOrigins.length) {
      fail(
        "--insecureNoAuth cannot be combined with --allowedHosts / --allowedOrigins (PAPERLESS_MCP_ALLOWED_HOSTS / _ORIGINS).",
        "A proxy such as tailscale serve would let every device it serves act with your Paperless token. Use per-client tokens instead."
      );
    }
    if (!resolvedToken) fail("--insecureNoAuth needs a server-wide token: set PAPERLESS_API_KEY.");
    console.error("WARNING: HTTP mode without authentication (--insecureNoAuth). Every local process can use your Paperless token through this port.");
    auth = { insecureApi: new PaperlessAPI(resolvedBaseUrl!, resolvedToken!) };
  } else {
    if (resolvedToken) {
      fail(
        "In HTTP mode each client sends its own Paperless token (Authorization: Bearer <token>), so a server-wide token is not used.",
        "Unset PAPERLESS_API_KEY / --token. For a loopback-only setup without authentication, pass --insecureNoAuth instead."
      );
    }
    auth = { verify: paperlessTokenVerifier(resolvedBaseUrl!) };
  }
  if (resolvedFileRoot) {
    console.error("Note: PAPERLESS_FILE_ROOT / --fileRoot is ignored in HTTP mode: clients send files through one-time upload links or as base64.");
  }

  const hosts = [...LOOPBACK_NAMES, ...extraHosts];
  const origins = [...LOOPBACK_NAMES, ...extraOrigins];
  if (!loopbackBind && hosts.length === LOOPBACK_NAMES.length) {
    console.error(
      `Note: listening on ${resolvedHost}, but only loopback Host headers are accepted. Add the name clients use with --allowedHosts (e.g. paperless-mcp.example.ts.net).`
    );
  }

  const { app, shutdown } = createHttpApp({
    baseUrl: resolvedBaseUrl!,
    publicUrl: resolvedPublicUrl,
    mcpPublicUrl: checkedMcpPublicUrl(mcpPublicUrl || process.env.PAPERLESS_MCP_PUBLIC_URL),
    allowedHosts: hosts,
    allowedOrigins: origins,
    auth,
    approval: resolvedApproval,
    profile: resolvedProfile,
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      void shutdown().finally(() => process.exit(0));
    });
  }
  const server = app.listen(resolvedPort, resolvedHost, () => {
    console.error(`MCP Streamable HTTP server listening on http://${resolvedHost}:${resolvedPort}/mcp`);
  });
  server.on("error", (err) => fail(`Could not listen on ${resolvedHost}:${resolvedPort}: ${err.message}`));
}

function startStdio() {
  if (!resolvedToken) fail("Set PAPERLESS_API_KEY (or --token) to your Paperless API token.");
  const api = new PaperlessAPI(resolvedBaseUrl!, resolvedToken!);
  const fileInput = resolvedFileRoot
    ? { mode: "local" as const, fileRoot: checkedFileRoot(resolvedFileRoot) }
    : { mode: "local" as const };
  // serveStdio negotiates the protocol era per connection, so 2025-era and
  // 2026-07-28 clients are both served from the same factory.
  serveStdio(() => createServer(api, resolvedPublicUrl, { fileInput, approval: resolvedApproval, profile: resolvedProfile }), {
    transport: new StdioServerTransport(process.stdin, process.stdout, {
      maxBufferSize: STDIO_MAX_MESSAGE_BYTES,
    }),
  });
}

if (useHttp) startHttp();
else startStdio();
