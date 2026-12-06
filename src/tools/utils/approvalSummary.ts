import { z } from "zod";
import { PaperlessAPI } from "../../api/PaperlessAPI";
import { quoteUntrusted } from "../../approval";
import { buildQueryString } from "./queryString";

/**
 * `confirm` on a tool that asks for approval. Only mode `off` reads it; with
 * prompts on, the human's answer decides. Never sent to Paperless.
 */
export const approvalConfirmField = z
  .boolean()
  .optional()
  .describe("Only used when approval prompts are off (PAPERLESS_APPROVAL=off); not a human check.");

/**
 * Where data goes (addresses, hosts) is quoted in full: a cut-off end could
 * hide the real domain behind a familiar-looking start.
 */
export const quoteDestination = (text: string) => quoteUntrusted(text, Infinity);

/** How many documents a prompt names before it summarises the rest. */
export const LISTED_DOCUMENTS = 5;

const documentLine = (id: number, title: string | undefined) =>
  `Document ${id}: ${title === undefined ? "(title unavailable)" : quoteUntrusted(title)}`;

/** One line per document (id and quoted title), as Paperless returned them. */
export function describeDocuments(docs: Array<{ id: number; title: string }>, total = docs.length): string[] {
  const lines = docs.map((d) => documentLine(d.id, d.title));
  if (total > docs.length) lines.push(`…and ${total - docs.length} more`);
  return lines;
}

/**
 * Fetches the titles of `ids` (the first `limit` of them) and describes them.
 * An id Paperless doesn't return is still listed, marked as unavailable.
 */
export async function describeDocumentIds(
  api: PaperlessAPI,
  ids: number[],
  limit = LISTED_DOCUMENTS
): Promise<string[]> {
  const shown = ids.slice(0, limit);
  const page = await api.getDocuments(
    `?${buildQueryString({ id__in: shown.join(","), fields: "id,title", page_size: shown.length })}`
  );
  const titles = new Map((page.results ?? []).map((d) => [d.id, d.title]));
  const lines = shown.map((id) => documentLine(id, titles.get(id)));
  if (ids.length > shown.length) lines.push(`…and ${ids.length - shown.length} more`);
  return lines;
}

/** Comma-separated addresses, each quoted in full. */
export const quoteAddresses = (addresses: string) =>
  addresses
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean)
    .map(quoteDestination)
    .join(", ");

/** Workflow action types that send something out of Paperless. */
const EMAIL = 3;
const WEBHOOK = 4;

/** The parts of a workflow action that decide where it sends documents. */
export interface OutboundActionShape {
  id?: number | null;
  type?: number;
  email?: { to?: string; include_document?: boolean } | null;
  webhook?: { url?: string; include_document?: boolean } | null;
}

export const isOutboundAction = (action: OutboundActionShape) =>
  action.type === EMAIL || action.type === WEBHOOK;

/** Where an email or webhook action sends to, or undefined for other actions. */
export function outboundTarget(action: OutboundActionShape): string | undefined {
  if (action.type === EMAIL) return action.email?.to ?? "";
  if (action.type === WEBHOOK) return action.webhook?.url ?? "";
  return undefined;
}

/** Paperless returns secrets as asterisks; sent back, they mean "keep the stored value". */
const isMasked = (value: string) => /^\*+$/.test(value);

/**
 * Whether `next` sends somewhere `stored` didn't: a new email or webhook
 * action, one that became one, or one whose recipient or URL changed. A
 * masked target sent back counts as unchanged.
 */
export function isNewOutboundTarget(next: OutboundActionShape, stored: OutboundActionShape | undefined): boolean {
  if (!isOutboundAction(next)) return false;
  if (!stored || stored.type !== next.type) return true;
  const target = outboundTarget(next)!;
  return !isMasked(target) && target !== outboundTarget(stored);
}

/** Plain-language line naming where an email or webhook action sends to. */
export function describeOutboundAction(action: OutboundActionShape): string {
  const config = action.type === EMAIL ? action.email : action.webhook;
  const attached = config?.include_document ? ", with the document attached" : "";
  if (action.type === EMAIL) {
    return `Sends an email to ${quoteAddresses(action.email?.to ?? "") || "(no recipient)"}${attached}`;
  }
  const url = action.webhook?.url ?? "";
  let host: string | undefined;
  try {
    host = new URL(url).host;
  } catch {
    host = undefined;
  }
  return host
    ? `Calls a webhook on host ${quoteDestination(host)} (URL ${quoteUntrusted(url, 200)})${attached}`
    : `Calls a webhook at ${quoteDestination(url)}${attached}`;
}
