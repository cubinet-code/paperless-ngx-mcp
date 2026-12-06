import type { ToolAnnotations } from "@modelcontextprotocol/server";

export const Annotations = {
  READ: { readOnlyHint: true },
  CREATE: { readOnlyHint: false, destructiveHint: false },
  UPDATE: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  DELETE: { readOnlyHint: false, destructiveHint: true },
  /** Writes that send data or trigger actions outside Paperless (email, public links, webhooks, mail servers). */
  OUTBOUND: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  BULK_EDIT: { readOnlyHint: false, destructiveHint: true },
} as const satisfies Record<string, ToolAnnotations>;
