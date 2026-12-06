#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { parseArgs } from "node:util";
import { PaperlessAPI } from "./api/PaperlessAPI";
import { createHttpApp } from "./httpApp";
import { createServer } from "./server";

const {
  values: {
    baseUrl,
    token,
    http: useHttp,
    port,
    publicUrl,
    maxSessions,
    sessionIdleMinutes,
  },
} = parseArgs({
  options: {
    baseUrl: { type: "string" },
    token: { type: "string" },
    http: { type: "boolean", default: false },
    port: { type: "string" },
    publicUrl: { type: "string", default: "" },
    maxSessions: { type: "string" },
    sessionIdleMinutes: { type: "string" },
  },
  allowPositionals: true,
});

const resolvedBaseUrl = baseUrl || process.env.PAPERLESS_URL;
const resolvedToken = token || process.env.PAPERLESS_API_KEY;
const resolvedPublicUrl =
  publicUrl || process.env.PAPERLESS_PUBLIC_URL || resolvedBaseUrl;
const resolvedPort = port ? parseInt(port, 10) : 3000;

const positiveNumber = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

const resolvedMaxSessions = positiveNumber(
  maxSessions || process.env.PAPERLESS_MAX_SESSIONS
);
const resolvedIdleMinutes = positiveNumber(
  sessionIdleMinutes || process.env.PAPERLESS_SESSION_IDLE_MINUTES
);

if (!resolvedBaseUrl || !resolvedToken) {
  console.error(
    "Usage: paperless-ngx-mcp --baseUrl <url> --token <token> [--http] [--port <port>] [--publicUrl <url>]"
  );
  console.error(
    "Or set PAPERLESS_URL and PAPERLESS_API_KEY environment variables."
  );
  process.exit(1);
}

async function main() {
  const api = new PaperlessAPI(resolvedBaseUrl!, resolvedToken!);

  if (useHttp) {
    const { app, shutdown } = createHttpApp({
      api,
      publicUrl: resolvedPublicUrl,
      maxSessions: resolvedMaxSessions,
      sessionIdleTimeoutMs: resolvedIdleMinutes
        ? resolvedIdleMinutes * 60 * 1000
        : undefined,
    });
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      process.on(signal, () => {
        void shutdown().finally(() => process.exit(0));
      });
    }
    app.listen(resolvedPort, () => {
      console.log(
        `MCP Streamable HTTP Server listening on port ${resolvedPort}`
      );
    });
  } else {
    // serveStdio negotiates the protocol era per connection, so 2025-era and
    // 2026-07-28 clients are both served from the same factory.
    serveStdio(() => createServer(api, resolvedPublicUrl));
  }
}

main().catch((e) => console.error(e.message));
