import type { ToolAnnotations } from "@modelcontextprotocol/server";

export const Annotations = {
  READ: { readOnlyHint: true },
  CREATE: { readOnlyHint: false, destructiveHint: false },
  UPDATE: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  DELETE: { readOnlyHint: false, destructiveHint: true },
  /** Writes that send data or trigger actions outside Paperless (email, public links, webhooks, mail servers). */
  OUTBOUND: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  /** Outbound writes that can also remove data outside Paperless (a mail rule can delete or move mail on the IMAP server). */
  OUTBOUND_DESTRUCTIVE: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  BULK_EDIT: { readOnlyHint: false, destructiveHint: true },
} as const satisfies Record<string, ToolAnnotations>;
