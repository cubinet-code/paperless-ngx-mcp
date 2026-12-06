import { CallToolResult } from "@modelcontextprotocol/server";

const CONFIRM_MESSAGE =
  "Confirmation required for destructive operation. Set confirm: true to proceed.";

export function requireConfirm(confirm: boolean | undefined): void {
  if (!confirm) throw new Error(CONFIRM_MESSAGE);
}

export const deletedResponse = (): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ status: "deleted" }) }],
});

export function parseFilenameFromContentDisposition(
  header: string | null | undefined,
  fallback: string
): string {
  return (
    header?.split("filename=")[1]?.replace(/"/g, "") || fallback
  );
}

/**
 * Absolute URI for a binary resource embedded in a tool result. The MCP spec
 * requires `uri` to be a URI, and strict clients drop results that carry a
 * bare file name. Each segment is percent-encoded, so a file name from
 * Paperless (which can contain "/", "?" or "#") stays one path segment.
 * The URI only labels the inline bytes; it can't be fetched.
 */
export function resourceUri(...segments: (string | number)[]): string {
  return `paperless://files/${segments.map((s) => encodeURIComponent(String(s))).join("/")}`;
}
