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
const LISTED_DOCUMENTS = 5;

/** What a prompt shows to identify a document. */
export interface DocumentIdentity {
  id: number;
  title?: string;
  original_file_name?: string | null;
  added?: string | null;
}

/** The document fields `describeDocument` reads, for a `fields=` query. */
export const DOCUMENT_IDENTITY_FIELDS = ["id", "title", "original_file_name", "added"];

/**
 * One line naming a document: id, quoted title, and the original file name and
 * added date, which (unlike the title) an agent can't change, so a retitled
 * document can't pass for another one.
 */
export function describeDocument(doc: DocumentIdentity): string {
  const title = doc.title === undefined ? "(title unavailable)" : quoteUntrusted(doc.title);
  const details = [
    doc.original_file_name ? `file ${quoteUntrusted(doc.original_file_name)}` : "",
    doc.added ? `added ${doc.added.slice(0, 10)}` : "",
  ].filter(Boolean);
  return `Document ${doc.id}: ${title}${details.length ? ` (${details.join(", ")})` : ""}`;
}

/** One line per document for the first `limit` of `docs`, then how many more. */
export function describeDocuments(
  docs: DocumentIdentity[],
  total = docs.length,
  limit = LISTED_DOCUMENTS
): string[] {
  const shown = docs.slice(0, limit);
  const lines = shown.map(describeDocument);
  if (total > shown.length) lines.push(`…and ${total - shown.length} more`);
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
    `?${buildQueryString({ id__in: shown.join(","), fields: DOCUMENT_IDENTITY_FIELDS.join(","), page_size: shown.length })}`
  );
  const found = new Map((page.results ?? []).map((d) => [d.id, d]));
  const lines = shown.map((id) => describeDocument(found.get(id) ?? { id }));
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

interface EmailSettings {
  id?: number | null;
  to?: string;
  subject?: string;
  body?: string;
  include_document?: boolean;
}

interface WebhookSettings {
  id?: number | null;
  url?: string;
  use_params?: boolean;
  as_json?: boolean;
  params?: Record<string, string> | null;
  headers?: Record<string, string> | null;
  body?: string | null;
  include_document?: boolean;
}

/** The parts of a workflow action that decide what it sends out of Paperless, and where. */
export interface OutboundActionShape {
  id?: number | null;
  type?: number;
  email?: EmailSettings | null;
  webhook?: WebhookSettings | null;
}

export const isOutboundAction = (action: OutboundActionShape) =>
  action.type === EMAIL || action.type === WEBHOOK;

/** A masked secret (all asterisks), as our tools return header and param values. */
const isMasked = (value: string) => /^\*+$/.test(value);

/**
 * Header and param values sent back masked keep the stored value, so a
 * round-tripped webhook doesn't store asterisks. Only for the same settings
 * (no other settings id); a masked key the stored webhook lacks stays as sent.
 */
export function restoreMaskedWebhookValues<T extends WebhookSettings | null | undefined>(
  next: T,
  stored: WebhookSettings | null | undefined
): T {
  if (!next || !stored || (next.id != null && next.id !== stored.id)) return next;
  const restore = (incoming?: Record<string, string> | null, kept?: Record<string, string> | null) =>
    incoming
      ? Object.fromEntries(
          Object.entries(incoming).map(([key, value]) => [
            key,
            isMasked(value) && kept && Object.hasOwn(kept, key) ? kept[key] : value,
          ])
        )
      : incoming;
  return {
    ...next,
    ...(next.params !== undefined ? { params: restore(next.params, stored.params) } : {}),
    ...(next.headers !== undefined ? { headers: restore(next.headers, stored.headers) } : {}),
  };
}

/** Shown when a changed webhook URL will receive header and param values that were stored for the old one. */
const KEEPS_STORED_VALUES = "Keeps the stored header/param values (sent to the new URL)";

/**
 * Whether the write leaves any stored header or param value in place: sent back
 * masked or unchanged, or left out of a settings object that names its row
 * (Paperless then keeps the stored map).
 */
function keepsStoredValues(next: WebhookSettings, stored: WebhookSettings | null | undefined): boolean {
  if (!stored || (next.id != null && next.id !== stored.id)) return false;
  const restored = restoreMaskedWebhookValues(next, stored);
  return (["headers", "params"] as const).some((field) => {
    const kept = stored[field];
    const after = restored[field] === undefined && next.id != null ? kept : restored[field];
    return !!kept && !!after && Object.entries(after).some(([key, value]) => kept[key] === value);
  });
}

/** Whether a sent header or param map differs from the stored one; masked values of stored keys are unchanged. */
function mapChanged(next: Record<string, string> | null | undefined, stored: Record<string, string> | null | undefined): boolean {
  if (next === undefined) return false;
  const n = next ?? {};
  const s = stored ?? {};
  if (Object.keys(n).length !== Object.keys(s).length) return true;
  return Object.entries(n).some(([key, value]) => !(key in s) || (!isMasked(value) && value !== s[key]));
}

function attachmentChange(next: boolean | undefined, stored: boolean | undefined): string[] {
  if (next === undefined || next === (stored ?? false)) return [];
  return [next ? "now attaches the document" : "no longer attaches the document"];
}

function changedSettings(
  next: EmailSettings | WebhookSettings | null | undefined,
  stored: EmailSettings | WebhookSettings | null | undefined,
  fields: Array<[string, string]>
): string[] {
  if (!next) return [];
  const before = (stored ?? {}) as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  const changes: string[] = [];
  if (next.id != null && next.id !== stored?.id) changes.push("uses the settings of another action");
  for (const [field, label] of fields) {
    if (field === "params" || field === "headers") {
      if (mapChanged(after[field] as Record<string, string> | null | undefined, before[field] as Record<string, string> | null)) {
        changes.push(`${label} changed`);
      }
    } else if (after[field] !== undefined && (after[field] ?? null) !== (before[field] ?? null)) {
      changes.push(`${label} changed`);
    }
  }
  return [...changes, ...attachmentChange(next.include_document, stored?.include_document)];
}

/**
 * How `next` changes what an action sends out of Paperless, compared with
 * `stored` (its current state, if any): `"new"` for a new email or webhook
 * action or one that became one; the changed settings of an existing one;
 * undefined when nothing it sends out changes. Only settings that are sent
 * are compared; masked header and param values count as unchanged.
 */
export function outboundChanges(
  next: OutboundActionShape,
  stored: OutboundActionShape | undefined
): "new" | string[] | undefined {
  if (!isOutboundAction(next)) return undefined;
  if (!stored || stored.type !== next.type) return "new";
  const changes =
    next.type === EMAIL
      ? changedSettings(next.email, stored.email, [["to", "recipient"], ["subject", "subject"], ["body", "body"]])
      : changedSettings(next.webhook, stored.webhook, [
          ["url", "URL"],
          ["use_params", "use_params"],
          ["as_json", "as_json"],
          ["params", "parameters"],
          ["headers", "headers"],
          ["body", "body"],
        ]);
  if (next.type === WEBHOOK && changes.includes("URL changed") && next.webhook && keepsStoredValues(next.webhook, stored.webhook)) {
    changes.push(KEEPS_STORED_VALUES);
  }
  return changes.length > 0 ? changes : undefined;
}

/**
 * Plain-language line naming where an email or webhook action sends to,
 * followed by what changed when `changes` lists it.
 */
export function describeOutboundAction(action: OutboundActionShape, changes?: "new" | string[]): string {
  const config = action.type === EMAIL ? action.email : action.webhook;
  const attached = config?.include_document ? ", with the document attached" : "";
  const listed = Array.isArray(changes) ? changes.filter((change) => change !== KEEPS_STORED_VALUES) : [];
  const changed =
    (listed.length > 0 ? ` — ${listed.join(", ")}` : "") +
    (Array.isArray(changes) && changes.includes(KEEPS_STORED_VALUES) ? `\n${KEEPS_STORED_VALUES}` : "");
  if (action.type === EMAIL) {
    return `Sends an email to ${quoteAddresses(action.email?.to ?? "") || "(no recipient)"}${attached}${changed}`;
  }
  const url = action.webhook?.url ?? "";
  let host: string | undefined;
  try {
    host = new URL(url).host;
  } catch {
    host = undefined;
  }
  return host
    ? `Calls a webhook on host ${quoteDestination(host)} (URL ${quoteUntrusted(url, 200)})${attached}${changed}`
    : `Calls a webhook at ${quoteDestination(url)}${attached}${changed}`;
}

/** Workflow action types that change documents' owner and permissions (1, 2) or move them to the trash (6). */
const ASSIGNMENT = 1;
const REMOVAL = 2;
const MOVE_TO_TRASH = 6;

/** The parts of a workflow action that decide whether it trashes documents or changes who owns or sees them. */
export interface AccessActionShape {
  type?: number;
  assign_owner?: number | null;
  assign_view_users?: number[] | null;
  assign_view_groups?: number[] | null;
  assign_change_users?: number[] | null;
  assign_change_groups?: number[] | null;
  remove_all_owners?: boolean;
  remove_owners?: number[] | null;
  remove_all_permissions?: boolean;
  remove_view_users?: number[] | null;
  remove_view_groups?: number[] | null;
  remove_change_users?: number[] | null;
  remove_change_groups?: number[] | null;
}

/** The action fields `accessEffects` reads, besides `type`. */
export const ACCESS_FIELDS = [
  "assign_owner", "assign_view_users", "assign_view_groups", "assign_change_users", "assign_change_groups",
  "remove_all_owners", "remove_owners", "remove_all_permissions",
  "remove_view_users", "remove_view_groups", "remove_change_users", "remove_change_groups",
] as const satisfies ReadonlyArray<keyof AccessActionShape>;

const idList = (ids: number[]) => [...ids].sort((a, b) => a - b).join(", ");

/** "users 2, 4 and groups 3" (sorted ids), or "" when both lists are empty. */
export function describePrincipals(users?: number[] | null, groups?: number[] | null): string {
  return [users?.length ? `users ${idList(users)}` : "", groups?.length ? `groups ${idList(groups)}` : ""]
    .filter(Boolean)
    .join(" and ");
}

/**
 * Plain-language lines for what a workflow action does to documents' existence
 * or access: moving them to the trash, or setting or removing owner and
 * permissions. Empty for every other action.
 */
export function accessEffects(action: AccessActionShape): string[] {
  const lines: string[] = [];
  const grant = (verb: string, users?: number[] | null, groups?: number[] | null) => {
    const who = describePrincipals(users, groups);
    if (who) lines.push(`${verb} ${who}`);
  };
  switch (action.type) {
    case MOVE_TO_TRASH:
      return ["Moves matching documents to the trash"];
    case ASSIGNMENT:
      if (action.assign_owner != null) lines.push(`Sets the owner to user ${action.assign_owner}`);
      grant("Grants view to", action.assign_view_users, action.assign_view_groups);
      grant("Grants change to", action.assign_change_users, action.assign_change_groups);
      return lines;
    case REMOVAL:
      if (action.remove_all_owners) lines.push("Removes the owner");
      else grant("Removes the owner if it is", action.remove_owners);
      if (action.remove_all_permissions) lines.push("Removes all view and change permissions");
      else {
        grant("Revokes view from", action.remove_view_users, action.remove_view_groups);
        grant("Revokes change from", action.remove_change_users, action.remove_change_groups);
      }
      return lines;
    default:
      return [];
  }
}

/**
 * What a new or changed action does to documents' existence or access, when
 * that is new: its `accessEffects` when it has any and `stored` (the action
 * before, with the same fields merged in) had different ones; else undefined.
 */
export function accessChanges(next: AccessActionShape, stored: AccessActionShape | undefined): string[] | undefined {
  const after = accessEffects(next);
  if (after.length === 0) return undefined;
  if (stored && accessEffects(stored).join("\n") === after.join("\n")) return undefined;
  return after;
}

/** `stored` with every field `sent` defines laid over it: how Paperless reads a partial action (omitted fields keep their value). */
export function mergeAction<T extends object>(stored: T | undefined, sent: Partial<T>): T {
  const defined = Object.fromEntries(Object.entries(sent).filter(([, value]) => value !== undefined));
  return { ...(stored ?? {}), ...defined } as T;
}
