import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { PaperlessAPI } from "../api/PaperlessAPI";
import { quoteUntrusted, type ApprovalGate } from "../approval";
import { Annotations } from "./utils/annotations";
import { approvalConfirmField, describeDocument, describeDocumentIds, DOCUMENT_IDENTITY_FIELDS } from "./utils/approvalSummary";
import { withErrorHandling } from "./utils/middlewares";
import { buildQueryString } from "./utils/queryString";
import { deletedResponse, requireConfirm } from "./utils/responses";
import { paginationFields } from "./utils/schemas";

/** Which file a share link hands out: the archived PDF/A by default, or the file as uploaded. */
const describeFileVersion = (version: "archive" | "original" | undefined) =>
  version === "original" ? "File: original (as uploaded)" : "File: archive version (default)";

export function registerShareLinkTools(
  server: McpServer,
  api: PaperlessAPI,
  approval: ApprovalGate
) {
  server.registerTool(
    "list_share_links",
    {
      description: "List all share links with optional filtering by creation date, expiration date, and pagination.",
      inputSchema: z.object({
        ...paginationFields,
        ordering: z.string().optional(),
      }),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const queryString = buildQueryString(args);
      const response = await api.request(
        `/share_links/${queryString ? `?${queryString}` : ""}`
      );
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "get_share_link",
    {
      description: "Get a specific share link by ID with full details.",
      inputSchema: z.object({ id: z.number() }),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const response = await api.request(`/share_links/${args.id}/`);
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "create_share_link",
    {
      description: "Create a share link for a document. Optionally set an expiration date and file version (archive or original). Share links can't be edited afterwards — to change the expiry, delete and recreate. To share several documents as one ZIP link, use create_share_link_bundle.",
      inputSchema: z.object({
        document: z.number().describe("The document ID to share"),
        expiration: z
          .string()
          .nullable()
          .optional()
          .describe("Expiration date-time in ISO format, or null for no expiry"),
        file_version: z
          .enum(["archive", "original"])
          .optional()
          .describe("Which file version to share (default: archive)"),
        confirm: approvalConfirmField,
      }),
      annotations: Annotations.OUTBOUND,
    },
    withErrorHandling(async (args, ctx) => {
      const { confirm, ...link } = args;
      const doc = await api.getDocument(link.document, DOCUMENT_IDENTITY_FIELDS);
      const verdict = await approval(ctx, {
        tool: "create_share_link",
        args,
        summary: [
          "Create a public share link (anyone with the link can download the file) for:",
          describeDocument(doc),
          `Expires: ${link.expiration ? quoteUntrusted(link.expiration) : "never"}`,
          describeFileVersion(link.file_version),
        ],
      });
      if (verdict !== "approved") return verdict;
      const response = await api.request("/share_links/", {
        method: "POST",
        body: JSON.stringify(link),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "delete_share_link",
    {
      description: "⚠️ DESTRUCTIVE: Permanently delete a share link. The shared URL will stop working.",
      inputSchema: z.object({
        id: z.number(),
        confirm: z
          .boolean()
          .describe("Must be true to confirm this destructive operation"),
      }),
      annotations: Annotations.DELETE,
    },
    withErrorHandling(async (args) => {
      requireConfirm(args.confirm);
      await api.request(`/share_links/${args.id}/`, { method: "DELETE" });
      return deletedResponse();
    })
  );

  server.registerTool(
    "list_document_share_links",
    {
      description: "List all share links for a specific document.",
      inputSchema: z.object({
        id: z.number().describe("The document ID"),
      }),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const response = await api.request(
        `/documents/${args.id}/share_links/`
      );
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "list_share_link_bundles",
    {
      description: "List share link bundles (one public link to a ZIP of several documents) with optional status filter and pagination.",
      inputSchema: z.object({
        ...paginationFields,
        ordering: z.string().optional(),
        status: z.enum(["pending", "processing", "ready", "failed"]).optional(),
      }),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const queryString = buildQueryString(args);
      const response = await api.request(
        `/share_link_bundles/${queryString ? `?${queryString}` : ""}`
      );
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "get_share_link_bundle",
    {
      description: "Get one share link bundle, including its build status (pending → processing → ready or failed), size and last_error.",
      inputSchema: z.object({ id: z.number() }),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const response = await api.request(`/share_link_bundles/${args.id}/`);
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "create_share_link_bundle",
    {
      description: "Create ONE public share link for a ZIP of several documents. The ZIP is built in the background: the bundle starts as status 'pending' and becomes usable once get_share_link_bundle reports 'ready'. The `slug` identifies the public link.",
      inputSchema: z.object({
        document_ids: z.array(z.number()).min(1).describe("Documents to include"),
        expiration_days: z.number().int().min(1).nullable().optional().describe("Days until the link expires; omit or null for no expiry"),
        file_version: z.enum(["archive", "original"]).optional().describe("Which file of each document to include (default archive)"),
        confirm: approvalConfirmField,
      }),
      annotations: Annotations.OUTBOUND,
    },
    withErrorHandling(async (args, ctx) => {
      const { confirm, ...bundle } = args;
      const verdict = await approval(ctx, {
        tool: "create_share_link_bundle",
        args,
        summary: [
          `Create one public share link (anyone with the link can download a ZIP) for ${bundle.document_ids.length} document(s):`,
          ...(await describeDocumentIds(api, bundle.document_ids, bundle.document_ids.length)),
          `Expires: ${bundle.expiration_days ? `in ${bundle.expiration_days} days` : "never"}`,
          describeFileVersion(bundle.file_version),
        ],
      });
      if (verdict !== "approved") return verdict;
      const response = await api.request("/share_link_bundles/", {
        method: "POST",
        body: JSON.stringify(bundle),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "rebuild_share_link_bundle",
    {
      description: "Re-queue a share link bundle's ZIP build, e.g. after it failed or its documents changed. The link (slug) stays the same.",
      inputSchema: z.object({ id: z.number() }),
      annotations: Annotations.OUTBOUND,
    },
    withErrorHandling(async (args) => {
      const response = await api.request(`/share_link_bundles/${args.id}/rebuild/`, {
        method: "POST",
      });
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "delete_share_link_bundle",
    {
      description: "⚠️ DESTRUCTIVE: Permanently delete a share link bundle. Its public link stops working; the documents are not affected.",
      inputSchema: z.object({
        id: z.number(),
        confirm: z.boolean().describe("Must be true to confirm this destructive operation"),
      }),
      annotations: Annotations.DELETE,
    },
    withErrorHandling(async (args) => {
      requireConfirm(args.confirm);
      await api.request(`/share_link_bundles/${args.id}/`, { method: "DELETE" });
      return deletedResponse();
    })
  );
}
