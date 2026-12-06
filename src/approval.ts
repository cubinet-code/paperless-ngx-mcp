import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
  type ServerContext,
  type ServerOptions,
} from "@modelcontextprotocol/server";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";

/** `ask`: a human approves critical actions in a prompt. `off`: `confirm: true` suffices. */
export type ApprovalMode = "ask" | "off";

/** Reads PAPERLESS_APPROVAL / --approval. Unset means `ask`; anything but `ask` or `off` is refused. */
export function parseApprovalMode(value: string | undefined): ApprovalMode {
  if (value === undefined || value === "ask") return "ask";
  if (value === "off") return "off";
  throw new Error(`PAPERLESS_APPROVAL / --approval must be "ask" or "off", not ${JSON.stringify(value)}.`);
}

export interface ApprovalRequest {
  tool: string;
  /** The tool's arguments; an approval is valid for exactly these. */
  args: unknown;
  /** Plain-language lines built from server-fetched data, shown in the prompt. */
  summary: string[];
}

/**
 * Resolves `"approved"` when the tool may proceed. Anything else is the
 * tool's result as is: a prompt to show, a refusal, or "not approved".
 */
export type ApprovalGate = (
  ctx: ServerContext,
  request: ApprovalRequest
) => Promise<"approved" | CallToolResult | InputRequiredResult>;

const TTL_SECONDS = 300;
const MAX_PENDING = 1000;
const PROMPT_KEY = "approve";
const APPROVED = z.object({ approve: z.literal(true) });

const NO_ELICITATION =
  "This action needs your approval, but this MCP client can't show approval prompts. To allow it without a prompt, set PAPERLESS_APPROVAL=off (Claude Desktop: the extension's Approval setting). Nothing was changed.";
const NOT_APPROVED = "Not approved — nothing was changed.";
const CONFIRM_NEEDED =
  "Approval prompts are off (PAPERLESS_APPROVAL=off), so this action runs only with confirm: true. That guards against mistakes; it is not a human check. To be asked instead, set PAPERLESS_APPROVAL=ask (Claude Desktop: the extension's Approval setting). Nothing was changed.";

interface ApprovalState {
  /** Hash of tool, arguments and token. */
  h: string;
  /** Single-use nonce. */
  n: string;
}

// One key and one nonce store per process: over stateless HTTP the approving
// round reaches a different server instance than the one that asked.
const codec = createRequestStateCodec<ApprovalState>({ key: randomBytes(32), ttlSeconds: TTL_SECONDS });

/** Pass as `ServerOptions.requestState.verify`; rejects state this process didn't sign or that expired. */
export const approvalStateVerify = codec.verify;

/** Server options the approval flow relies on: signed state and short waits for an answer. */
export const APPROVAL_SERVER_OPTIONS = {
  requestState: { verify: approvalStateVerify },
  inputRequired: { roundTimeoutMs: 120_000, maxRounds: 3 },
} satisfies ServerOptions;

/** Nonces of prompts still awaiting an answer, with their expiry (ms). */
const pending = new Map<string, number>();

function issueNonce(): string {
  const now = Date.now();
  for (const [nonce, expires] of pending) {
    if (expires <= now) pending.delete(nonce);
  }
  // Oldest first: an evicted prompt is simply asked again.
  while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!);
  const nonce = randomBytes(16).toString("base64url");
  pending.set(nonce, now + TTL_SECONDS * 1000);
  return nonce;
}

function isLive(nonce: string): boolean {
  const expires = pending.get(nonce);
  return expires !== undefined && expires > Date.now();
}

/**
 * JSON with object keys sorted, so the same arguments always hash the same.
 * Only plain objects and arrays are walked: anything else (a Date, a Map, a
 * class instance) would hash as `{}` and match other arguments, so it throws.
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error("Approval can only bind plain JSON arguments; got a non-plain object.");
    }
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function approvalHash(tool: string, args: unknown, tokenHash: string | undefined): string {
  return createHash("sha256")
    .update(`${tool}\0${canonicalJson(args)}\0${tokenHash ?? ""}`)
    .digest("hex");
}

/** Whether the client can show a form prompt, judged the way the SDK will. */
function canPrompt(ctx: ServerContext, clientCapabilities?: () => ClientCapabilities | undefined): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope
    ? (envelope[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined)
    : clientCapabilities?.();
  const elicitation = capabilities?.elicitation as Record<string, unknown> | undefined;
  if (!elicitation) return false;
  return elicitation.form !== undefined || Object.keys(elicitation).length === 0;
}

const textResult = (text: string, isError?: true): CallToolResult => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError } : {}),
});

/**
 * Builds the gate critical tools call before acting.
 *
 * - `ask`: the first call returns one accept/decline prompt carrying signed
 *   state bound to the tool, its arguments and the caller's token. The retry
 *   that carries that state and an accepted `approve: true` is approved once.
 * - `off`: approved only with `confirm: true`. That guards against honest
 *   mistakes; it is not a human decision.
 *
 * @param tokenHash SHA-256 of the caller's Paperless token (HTTP); stdio has none.
 * @param clientCapabilities What a 2025-era client declared at initialize
 *   (`() => server.server.getClientCapabilities()`); 2026-era requests carry
 *   their own. Required for `ask`, so a 2025-era client can't be refused by
 *   accident.
 */
export function createApprovalGate(mode: "off"): ApprovalGate;
export function createApprovalGate(
  mode: ApprovalMode,
  tokenHash: string | undefined,
  clientCapabilities: () => ClientCapabilities | undefined
): ApprovalGate;
export function createApprovalGate(
  mode: ApprovalMode,
  tokenHash?: string,
  clientCapabilities?: () => ClientCapabilities | undefined
): ApprovalGate {
  return async (ctx, { tool, args, summary }) => {
    if (mode === "off") {
      const confirmed = (args as { confirm?: unknown } | undefined)?.confirm === true;
      return confirmed ? "approved" : textResult(CONFIRM_NEEDED, true);
    }

    const hash = approvalHash(tool, args, tokenHash);
    const state = ctx.mcpReq.requestState<Partial<ApprovalState>>();
    if (
      typeof state?.h === "string" &&
      typeof state.n === "string" &&
      state.h === hash &&
      isLive(state.n)
    ) {
      const responses = ctx.mcpReq.inputResponses;
      if (acceptedContent(responses, PROMPT_KEY, APPROVED)) {
        pending.delete(state.n);
        return "approved";
      }
      if (inputResponse(responses, PROMPT_KEY).kind === "elicit") {
        pending.delete(state.n);
        return textResult(NOT_APPROVED);
      }
    }

    if (!canPrompt(ctx, clientCapabilities)) return textResult(NO_ELICITATION, true);

    const requestState = await codec.mint({ h: hash, n: issueNonce() });
    return inputRequired({
      inputRequests: {
        [PROMPT_KEY]: inputRequired.elicit({
          message: `${summary.join("\n")}\n\nApprove this action?`,
          requestedSchema: {
            type: "object",
            properties: { approve: { type: "boolean", title: "Approve" } },
            required: ["approve"],
          },
        }),
      },
      requestState,
    });
  };
}

/**
 * Quotes text from Paperless (titles, file names, addresses) for a prompt.
 * Whitespace, control and invisible formatting characters collapse to one
 * space, embedded double quotes become single quotes so the text can't fake
 * the end of the quote, and long text is cut to `max` characters with `…`.
 */
export function quoteUntrusted(text: string, max = 80): string {
  const clean = text
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/"/g, "'")
    .trim();
  const chars = Array.from(clean);
  const shown = chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : clean;
  return `"${shown}"`;
}
