import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { PaperlessAPI } from "../api/PaperlessAPI";
import { quoteUntrusted, type ApprovalGate } from "../approval";
import { Annotations } from "./utils/annotations";
import {
  ACCESS_FIELDS,
  accessChanges,
  accessEffects,
  approvalConfirmField,
  describeOutboundAction,
  mergeAction,
  outboundChanges,
  restoreMaskedWebhookValues,
  type AccessActionShape,
  type OutboundActionShape,
} from "./utils/approvalSummary";
import { fetchAllPages, type PaginatedResponse } from "./utils/paginate";
import { withErrorHandling } from "./utils/middlewares";
import { buildQueryString } from "./utils/queryString";
import { deletedResponse, requireConfirm } from "./utils/responses";
import { CUSTOM_FIELD_QUERY_DESCRIPTION, CUSTOM_FIELD_VALUE_DESCRIPTION } from "./utils/descriptions";
import { paginationFields } from "./utils/schemas";

const idList = () => z.array(z.number()).optional();

export const workflowActionType = z
  .number()
  .int()
  .min(1)
  .max(8)
  .describe(
    "Action type: 1=assignment, 2=removal, 3=email, 4=webhook, 5=password removal (needs passwords), 6=move to trash, 7=remote OCR (its workflow must have a type-1 consumption-started trigger), 8=apply AI suggestions (needs ai_suggestion_fields; its workflow must have a trigger other than type 1)"
  );

export const workflowTriggerType = z
  .number()
  .int()
  .min(1)
  .max(5)
  .describe(
    "Trigger type: 1=consumption started, 2=document added, 3=document updated, 4=scheduled, 5=manual (runs only when started with edit_documents_bulk method run_workflow)"
  );

export const workflowActionFields = {
  assign_title: z.string().max(256).nullable().optional().describe("Type 1: Jinja2 title template"),
  assign_tags: idList(),
  assign_correspondent: z.number().nullable().optional(),
  assign_document_type: z.number().nullable().optional(),
  assign_storage_path: z.number().nullable().optional(),
  assign_owner: z.number().nullable().optional(),
  assign_view_users: idList(),
  assign_view_groups: idList(),
  assign_change_users: idList(),
  assign_change_groups: idList(),
  assign_custom_fields: idList().describe("Type 1: custom field IDs to add"),
  assign_custom_fields_values: z
    .record(
      z.string(),
      z.union([z.string(), z.number(), z.boolean(), z.array(z.number()), z.null()])
    )
    .nullable()
    .optional()
    .describe(
      `Type 1: values for assign_custom_fields keyed by custom field ID, e.g. {"7": "2026-01-01"}. ${CUSTOM_FIELD_VALUE_DESCRIPTION}`
    ),
  remove_all_tags: z.boolean().optional(),
  remove_tags: idList(),
  remove_all_correspondents: z.boolean().optional(),
  remove_correspondents: idList(),
  remove_all_document_types: z.boolean().optional(),
  remove_document_types: idList(),
  remove_all_storage_paths: z.boolean().optional(),
  remove_storage_paths: idList(),
  remove_all_custom_fields: z.boolean().optional(),
  remove_custom_fields: idList(),
  remove_all_owners: z.boolean().optional(),
  remove_owners: idList(),
  remove_all_permissions: z.boolean().optional(),
  remove_view_users: idList(),
  remove_view_groups: idList(),
  remove_change_users: idList(),
  remove_change_groups: idList(),
  email: z
    .object({
      id: z.number().nullable().optional().describe("Keep when editing an existing action's email settings"),
      subject: z.string(),
      body: z.string(),
      to: z.string().describe("Comma-separated email addresses"),
      include_document: z.boolean().optional(),
    })
    .nullable()
    .optional()
    .describe("Type 3: email configuration"),
  webhook: z
    .object({
      id: z.number().nullable().optional().describe("Keep when editing an existing action's webhook settings"),
      url: z.string(),
      use_params: z.boolean().optional(),
      as_json: z.boolean().optional().describe("Send params as a JSON body instead of form data"),
      params: z.record(z.string(), z.string()).nullable().optional(),
      headers: z.record(z.string(), z.string()).nullable().optional(),
      body: z.string().nullable().optional(),
      include_document: z.boolean().optional().describe("Attach the document file"),
    })
    .nullable()
    .optional()
    .describe("Type 4: webhook configuration"),
  passwords: z
    .array(z.string())
    .min(1)
    .nullable()
    .optional()
    .describe("Type 5 (required): PDF passwords to try, in order. The unlocked file is stored as a new version of the document. Tools return them masked (\"**********\"); send a masked list back unchanged to keep the stored passwords."),
  ai_suggestion_fields: z
    .array(z.enum(["title", "tags", "correspondent", "document_type", "storage_path", "created"]))
    .min(1)
    .nullable()
    .optional()
    .describe("Type 8 (required): which AI suggestions to apply. Needs AI enabled in Paperless."),
  ai_create_missing: z
    .boolean()
    .optional()
    .describe("Type 8: create suggested tags/correspondents/document types/storage paths that don't exist yet"),
  ai_overwrite_existing: z
    .boolean()
    .optional()
    .describe("Type 8: apply suggestions even when the document already has a value"),
};

export const workflowTriggerFields = {
  sources: z
    .array(z.number().int().min(1).max(4))
    .optional()
    .describe("Consumption-started (type 1) triggers only: consumption sources 1=consume folder, 2=API upload, 3=mail fetch, 4=web UI (default [1,2,3])"),
  filter_path: z.string().max(256).nullable().optional().describe("Consumption-started (type 1) triggers only: consume-folder path pattern, * wildcards allowed"),
  filter_filename: z
    .string()
    .max(256)
    .nullable()
    .optional()
    .describe("Filename pattern (the whole name must match, case-insensitive), * wildcards allowed. Works for every trigger type: at consumption start it checks the incoming file's name, for types 2–5 the document's original file name."),
  filter_mailrule: z.number().nullable().optional().describe("Consumption-started (type 1) triggers only: only documents fetched by this mail rule ID"),
  matching_algorithm: z
    .number()
    .int()
    .min(0)
    .max(5)
    .optional()
    .describe("Content match for `match`: 0=none, 1=any word, 2=all words, 3=exact, 4=regular expression, 5=fuzzy word. Checked for types 2–5 (added, updated, scheduled, manual) only — not at consumption start, when the document has no content or metadata yet."),
  match: z.string().max(256).optional(),
  is_insensitive: z.boolean().optional(),
  filter_has_tags: idList().describe("Document has ANY of these tags. Checked for types 2–5 (added, updated, scheduled, manual) only — not at consumption start, when the document has no content or metadata yet."),
  filter_has_all_tags: idList().describe("Document has ALL of these tags. Checked for types 2–5 (added, updated, scheduled, manual) only — not at consumption start, when the document has no content or metadata yet."),
  filter_has_not_tags: idList().describe("Document has NONE of these tags. Checked for types 2–5 (added, updated, scheduled, manual) only — not at consumption start, when the document has no content or metadata yet."),
  filter_has_any_correspondents: idList().describe("Correspondent is one of these. Checked for types 2–5 (added, updated, scheduled, manual) only — not at consumption start, when the document has no content or metadata yet."),
  filter_has_not_correspondents: idList().describe("Correspondent is none of these. Checked for types 2–5 (added, updated, scheduled, manual) only — not at consumption start, when the document has no content or metadata yet."),
  filter_has_any_document_types: idList().describe("Document type is one of these. Checked for types 2–5 (added, updated, scheduled, manual) only — not at consumption start, when the document has no content or metadata yet."),
  filter_has_not_document_types: idList().describe("Document type is none of these. Checked for types 2–5 (added, updated, scheduled, manual) only — not at consumption start, when the document has no content or metadata yet."),
  filter_has_any_storage_paths: idList().describe("Storage path is one of these. Checked for types 2–5 (added, updated, scheduled, manual) only — not at consumption start, when the document has no content or metadata yet."),
  filter_has_not_storage_paths: idList().describe("Storage path is none of these. Checked for types 2–5 (added, updated, scheduled, manual) only — not at consumption start, when the document has no content or metadata yet."),
  filter_custom_field_query: z.string().nullable().optional().describe(`${CUSTOM_FIELD_QUERY_DESCRIPTION} Checked for types 2–5 (added, updated, scheduled, manual) only — not at consumption start, when the document has no content or metadata yet.`),
  schedule_offset_days: z.number().int().optional().describe("Type 4: days to offset from schedule_date_field"),
  schedule_is_recurring: z.boolean().optional(),
  schedule_recurring_interval_days: z.number().int().min(1).optional(),
  schedule_date_field: z
    .enum(["added", "created", "modified", "custom_field"])
    .optional()
    .describe("Type 4: date the schedule is based on"),
  schedule_date_custom_field: z.number().nullable().optional().describe("Type 4 with schedule_date_field=custom_field: the date custom field ID"),
};

// create_workflow takes no nested ids: Paperless would otherwise attach an
// existing trigger (from a copied workflow) to the new one and rewrite it.
const newTriggerInput = z.object({ type: workflowTriggerType, ...workflowTriggerFields });
const newActionInput = z.object({ type: workflowActionType, ...workflowActionFields });

const nestedTriggerInput = newTriggerInput.extend({
  id: z.number().nullable().optional().describe("ID of an existing trigger to keep and modify. Omit to create a new trigger."),
});
const nestedActionInput = newActionInput.extend({
  id: z.number().nullable().optional().describe("ID of an existing action to keep and modify. Omit to create a new action."),
});

// PDF passwords of password-removal actions (type 5) never reach the model in
// clear text: tools return them masked, like Paperless does for mail passwords.
// A masked list sent back means "keep the stored passwords".
const PASSWORD_MASK = "**********";
const isMask = (value: string) => /^\*+$/.test(value);

interface MaskableAction {
  id?: number | null;
  passwords?: string[] | null;
  webhook?: OutboundActionShape["webhook"];
  [key: string]: unknown;
}

const maskValues = (map: Record<string, string>) => Object.fromEntries(Object.keys(map).map((key) => [key, PASSWORD_MASK]));

/** Hides PDF passwords and webhook header/param values (which usually carry credentials); keys, URL and body stay. */
function maskAction<T>(action: T): T {
  const a = action as MaskableAction | null;
  if (!a) return action;
  let masked = a;
  if (Array.isArray(a.passwords)) masked = { ...masked, passwords: a.passwords.map(() => PASSWORD_MASK) };
  const { webhook } = a;
  if (webhook && (webhook.headers || webhook.params)) {
    masked = {
      ...masked,
      webhook: {
        ...webhook,
        ...(webhook.headers ? { headers: maskValues(webhook.headers) } : {}),
        ...(webhook.params ? { params: maskValues(webhook.params) } : {}),
      },
    };
  }
  return masked as T;
}

function maskWorkflow<T>(workflow: T): T {
  const w = workflow as { actions?: unknown[] } | null;
  if (!w || !Array.isArray(w.actions)) return workflow;
  return { ...w, actions: w.actions.map(maskAction) } as T;
}

function maskPage<T>(page: T, maskItem: <U>(item: U) => U): T {
  const p = page as { results?: unknown[] } | null;
  if (!p || !Array.isArray(p.results)) return page;
  return { ...p, results: p.results.map(maskItem) } as T;
}

/** true for an all-masked list; throws for a list mixing masks and real passwords. */
function keepsStoredPasswords(passwords: string[] | null | undefined): boolean {
  if (!passwords?.some(isMask)) return false;
  if (!passwords.every(isMask)) {
    throw new Error(
      "Mixing masked and real passwords in one action isn't supported — send the masked list back unchanged to keep the stored passwords, or send the complete new list."
    );
  }
  return true;
}

function refuseMaskedPasswords(actions: MaskableAction[]): void {
  if (actions.some((a) => a.passwords?.some(isMask))) {
    throw new Error(
      "Masked passwords can't be copied into a new action — Paperless only stores them on the original. Provide the real passwords."
    );
  }
}

const hasMaskedWebhookValues = (action: OutboundActionShape) =>
  [action.webhook?.headers, action.webhook?.params].some((map) => map && Object.values(map).some(isMask));

function refuseMaskedWebhookValues(actions: OutboundActionShape[]): void {
  if (actions.some(hasMaskedWebhookValues)) {
    throw new Error(
      "A masked header or parameter value (**********) only keeps the value stored under exactly the same key on the same action; it can't be copied into a new action, another key or another action. Provide the real values."
    );
  }
}

/**
 * Paperless looks a settings `id` up without checking who owns it, so an action sent with another
 * action's webhook/email id would rewrite that row (URL, recipient) for the other workflow too and
 * keep its secret headers. Only the matched stored action's own settings id may be sent.
 */
function refuseForeignSettingsIds(action: OutboundActionShape, stored?: OutboundActionShape): void {
  for (const field of ["webhook", "email"] as const) {
    const id = action[field]?.id;
    if (id != null && id !== stored?.[field]?.id) {
      throw new Error(
        `The ${field} settings id ${id} doesn't belong to this action. Pointing an action at settings that another action owns would change them for both, and send their stored header and param values to the new URL. Omit the id for a new action; to change those settings, edit the workflow that owns them directly.`
      );
    }
  }
}

/**
 * Email settings belong on an email action (3) and webhook settings on a webhook action (4). Staged on
 * another type, they would change unseen until the type flips. Only an existing action's own stored
 * settings sent back unchanged (as get_workflow returns them) pass; null settings always do.
 */
function refuseMisplacedSettings(action: OutboundActionShape, stored?: OutboundActionShape): void {
  for (const [field, type, label] of [["email", 3, "an email"], ["webhook", 4, "a webhook"]] as const) {
    const sent = action[field];
    if (sent == null || action.type === type) continue;
    const kept = stored?.[field];
    const unchanged = kept != null && sent.id === kept.id && !outboundChanges({ type, [field]: sent }, { type, [field]: kept });
    if (!unchanged) {
      throw new Error(
        `${field} settings only belong on ${label} action (type ${type}), and this action is type ${action.type}. Leave ${field} out (or null), or set type ${type}.`
      );
    }
  }
}

/** What an action that is new, or changed from `stored`, does that needs a person's OK: sends documents out, trashes them or changes their access. */
function riskyChanges(action: OutboundActionShape & AccessActionShape, stored?: OutboundActionShape & AccessActionShape): string[] {
  const outbound = outboundChanges(action, stored);
  return [
    ...(outbound ? [describeOutboundAction(action, outbound)] : []),
    ...(accessChanges(mergeAction<AccessActionShape>(stored, action), stored) ?? []),
  ];
}

/** True when an incoming action is, or carries the settings of, an email or webhook action. */
const mayBeOutbound = (action: OutboundActionShape) =>
  action.type === 3 || action.type === 4 || action.email != null || action.webhook != null;

export function registerWorkflowTools(
  server: McpServer,
  api: PaperlessAPI,
  approval: ApprovalGate
) {
  server.registerTool(
    "list_workflow_actions",
    {
      description: "List all workflow actions with optional pagination. Webhook header and param values come back masked (**********); sending the mask back keeps the stored value.",
      inputSchema: z.object(paginationFields),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const queryString = buildQueryString(args);
      const response = await api.request(
        `/workflow_actions/${queryString ? `?${queryString}` : ""}`
      );
      return {
        content: [{ type: "text", text: JSON.stringify(maskPage(response, maskAction)) }],
      };
    })
  );

  server.registerTool(
    "get_workflow_action",
    {
      description: "Get a specific workflow action by ID. Webhook header and param values come back masked (**********); sending the mask back keeps the stored value.",
      inputSchema: z.object({ id: z.number() }),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const response = await api.request(`/workflow_actions/${args.id}/`);
      return {
        content: [{ type: "text", text: JSON.stringify(maskAction(response)) }],
      };
    })
  );

  server.registerTool(
    "create_workflow_action",
    {
      description: "Create ONE standalone workflow action. On its own an action does nothing, and Paperless deletes actions that belong to no workflow whenever any workflow is updated. To build an automation, use create_workflow with the actions inline; to change an action inside a workflow, use update_workflow (or update_workflow_action with the action id from get_workflow).",
      inputSchema: z.object({
        type: workflowActionType,
        ...workflowActionFields,
        confirm: approvalConfirmField,
      }),
      annotations: Annotations.OUTBOUND,
    },
    withErrorHandling(async (args, ctx) => {
      const { confirm, ...action } = args;
      refuseMaskedPasswords([action]);
      refuseMaskedWebhookValues([action]);
      refuseForeignSettingsIds(action);
      refuseMisplacedSettings(action);
      const risky = riskyChanges(action);
      if (risky.length > 0) {
        const verdict = await approval(ctx, {
          tool: "create_workflow_action",
          args,
          summary: ["Create a workflow action (not part of any workflow yet). It:", ...risky],
        });
        if (verdict !== "approved") return verdict;
      }
      const response = await api.request("/workflow_actions/", {
        method: "POST",
        body: JSON.stringify(action),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(maskAction(response)) }],
      };
    })
  );

  server.registerTool(
    "update_workflow_action",
    {
      description: "Update fields on ONE workflow action (PATCH — only fields you supply are changed). Use get_workflow_action first to see its current shape. It can't change webhook or email settings (Paperless 3.5.1 answers HTTP 500 to that): use update_workflow with the complete actions list from get_workflow for those, and for anything else that changes the actions of a whole workflow.",
      inputSchema: z.object({
        id: z.number(),
        type: workflowActionType.optional(),
        ...workflowActionFields,
        confirm: approvalConfirmField,
      }),
      annotations: Annotations.OUTBOUND,
    },
    withErrorHandling(async (args, ctx) => {
      const { id, confirm, ...data } = args;
      for (const field of ["webhook", "email"] as const) {
        if (data[field]) {
          throw new Error(
            `update_workflow_action can't change an action's ${field} settings: Paperless 3.5.1 answers HTTP 500 to that. Use update_workflow with the complete actions list from get_workflow (the settings keep their id).`
          );
        }
      }
      const keepPasswords = keepsStoredPasswords(data.passwords);
      const touchesAccess = data.type !== undefined || ACCESS_FIELDS.some((field) => data[field] !== undefined);
      if (keepPasswords || mayBeOutbound(data) || touchesAccess) {
        const current = await api.request<MaskableAction & OutboundActionShape & AccessActionShape>(`/workflow_actions/${id}/`);
        const after: OutboundActionShape = {
          type: data.type ?? current.type,
          email: data.email !== undefined ? data.email : current.email,
          webhook: data.webhook !== undefined ? data.webhook : current.webhook,
        };
        const changes = outboundChanges(after, current);
        const access = accessChanges(mergeAction<AccessActionShape>(current, data), current);
        if (changes || access) {
          const workflows = await fetchAllPages((qs) =>
            api.request<PaginatedResponse<{ name: string; actions?: Array<{ id?: number }> }>>(`/workflows/?${qs}`)
          );
          const names = workflows
            .filter((w) => w.actions?.some((a) => a.id === id))
            .map((w) => quoteUntrusted(w.name));
          const verdict = await approval(ctx, {
            tool: "update_workflow_action",
            args,
            summary: [
              `Change workflow action ${id} (${names.length ? `in workflow ${names.join(", ")}` : "not part of any workflow"}). It:`,
              ...(changes ? [describeOutboundAction(after, changes)] : []),
              ...(access ?? []),
            ],
          });
          if (verdict !== "approved") return verdict;
        }
        if (keepPasswords) {
          // Paperless re-validates a type-5 action on PATCH, so the stored
          // passwords have to be sent back rather than left out.
          data.passwords = current.passwords;
        }
      }
      const response = await api.request(`/workflow_actions/${id}/`, {
        method: "PATCH",
        body: JSON.stringify(data),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(maskAction(response)) }],
      };
    })
  );

  server.registerTool(
    "delete_workflow_action",
    {
      description: "⚠️ DESTRUCTIVE: Permanently delete a workflow action.",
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
      await api.request(`/workflow_actions/${args.id}/`, {
        method: "DELETE",
      });
      return deletedResponse();
    })
  );

  server.registerTool(
    "list_workflow_triggers",
    {
      description: "List all workflow triggers with optional pagination.",
      inputSchema: z.object(paginationFields),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const queryString = buildQueryString(args);
      const response = await api.request(
        `/workflow_triggers/${queryString ? `?${queryString}` : ""}`
      );
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "get_workflow_trigger",
    {
      description: "Get a specific workflow trigger by ID.",
      inputSchema: z.object({ id: z.number() }),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const response = await api.request(`/workflow_triggers/${args.id}/`);
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "create_workflow_trigger",
    {
      description: "Create ONE standalone workflow trigger. On its own a trigger does nothing, and Paperless deletes triggers that belong to no workflow whenever any workflow is updated. To build an automation, use create_workflow with the triggers inline; to change a trigger inside a workflow, use update_workflow (or update_workflow_trigger with the trigger id from get_workflow).",
      inputSchema: z.object({
        type: workflowTriggerType,
        ...workflowTriggerFields,
      }),
      annotations: Annotations.CREATE,
    },
    withErrorHandling(async (args) => {
      const response = await api.request("/workflow_triggers/", {
        method: "POST",
        body: JSON.stringify(args),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "update_workflow_trigger",
    {
      description: "Update fields on ONE workflow trigger (PATCH — only fields you supply are changed). Use get_workflow_trigger first to see its current shape.",
      inputSchema: z.object({
        id: z.number(),
        type: workflowTriggerType.optional(),
        ...workflowTriggerFields,
      }),
      annotations: Annotations.UPDATE,
    },
    withErrorHandling(async (args) => {
      const { id, ...data } = args;
      const response = await api.request(`/workflow_triggers/${id}/`, {
        method: "PATCH",
        body: JSON.stringify(data),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "delete_workflow_trigger",
    {
      description: "⚠️ DESTRUCTIVE: Permanently delete a workflow trigger.",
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
      await api.request(`/workflow_triggers/${args.id}/`, {
        method: "DELETE",
      });
      return deletedResponse();
    })
  );

  server.registerTool(
    "list_workflows",
    {
      description: "List workflows (each with its nested triggers and actions) with optional pagination. Filter by trigger_type (e.g. 5 for workflows you can run manually) or enabled. Webhook header and param values come back masked (**********); sending the mask back keeps the stored value.",
      inputSchema: z.object({
        ...paginationFields,
        trigger_type: z.number().int().min(1).max(5).optional().describe("Only workflows with a trigger of this type (1=consumption started, 2=added, 3=updated, 4=scheduled, 5=manual)"),
        enabled: z.boolean().optional(),
      }),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const queryString = buildQueryString(args);
      const response = await api.request(
        `/workflows/${queryString ? `?${queryString}` : ""}`
      );
      return {
        content: [{ type: "text", text: JSON.stringify(maskPage(response, maskWorkflow)) }],
      };
    })
  );

  server.registerTool(
    "get_workflow",
    {
      description: "Get one workflow by ID, including its full triggers and actions. Webhook header and param values come back masked (**********); sending the mask back keeps the stored value.",
      inputSchema: z.object({ id: z.number() }),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const response = await api.request(`/workflows/${args.id}/`);
      return {
        content: [{ type: "text", text: JSON.stringify(maskWorkflow(response)) }],
      };
    })
  );

  server.registerTool(
    "create_workflow",
    {
      description: "Create a complete workflow — the automation Paperless actually runs — with its triggers and actions in one call. The workflow runs its actions in order whenever ANY of its triggers matches. Example: strip PDF passwords from API uploads = triggers [{type: 2, sources: [2]}] + actions [{type: 5, passwords: [\"secret\"]}]. Triggers and actions are given as full objects (same fields as create_workflow_trigger / create_workflow_action). Paperless rejects a remote OCR action (7) without a consumption-started trigger (1), and an apply-AI-suggestions action (8) with only consumption-started triggers.",
      inputSchema: z.object({
        name: z.string().min(1).max(256),
        order: z.number().int().optional().describe("Run order relative to other workflows (lower runs first)"),
        enabled: z.boolean().optional().describe("Default true"),
        triggers: z.array(newTriggerInput).min(1).describe("New triggers (any id is ignored)"),
        actions: z.array(newActionInput).min(1).describe("New actions (any id is ignored)"),
        confirm: approvalConfirmField,
      }),
      annotations: Annotations.OUTBOUND,
    },
    withErrorHandling(async (args, ctx) => {
      const { confirm, ...workflow } = args;
      refuseMaskedPasswords(workflow.actions);
      refuseMaskedWebhookValues(workflow.actions);
      workflow.actions.forEach((action) => {
        refuseForeignSettingsIds(action);
        refuseMisplacedSettings(action);
      });
      const risky = workflow.actions.flatMap((action) => riskyChanges(action));
      if (risky.length > 0) {
        const verdict = await approval(ctx, {
          tool: "create_workflow",
          args,
          summary: [`Create workflow ${quoteUntrusted(workflow.name)}. Its actions:`, ...risky],
        });
        if (verdict !== "approved") return verdict;
      }
      const response = await api.request("/workflows/", {
        method: "POST",
        body: JSON.stringify(workflow),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(maskWorkflow(response)) }],
      };
    })
  );

  server.registerTool(
    "update_workflow",
    {
      description: "Update ONE workflow (PATCH). name/order/enabled change only when passed. ⚠️ `triggers` and `actions`, when passed, REPLACE the workflow's whole list: entries with an `id` update that existing item, entries without an `id` are created. Triggers and actions not included are deleted. To edit one action, call get_workflow first and send back the complete list with your change: a webhook or email settings object must keep its `id`, and header or param values shown as ********** keep the stored values.",
      inputSchema: z.object({
        id: z.number(),
        name: z.string().min(1).max(256).optional(),
        order: z.number().int().optional(),
        enabled: z.boolean().optional(),
        triggers: z.array(nestedTriggerInput).optional(),
        actions: z.array(nestedActionInput).optional(),
        confirm: approvalConfirmField,
      }),
      annotations: Annotations.OUTBOUND,
    },
    withErrorHandling(async (args, ctx) => {
      const { id, confirm, ...data } = args;
      const keepPasswords = data.actions?.some((a) => keepsStoredPasswords(a.passwords)) ?? false;
      const asksOnActions =
        !!data.actions &&
        (keepPasswords || data.actions.some((a) => mayBeOutbound(a) || a.id != null || accessEffects(a).length > 0));
      const carriesIds = [...(data.actions ?? []), ...(data.triggers ?? [])].some((item) => item.id != null);
      const current =
        asksOnActions || carriesIds
          ? await api.request<{
              name: string;
              triggers?: Array<{ id: number }>;
              actions: Array<MaskableAction & OutboundActionShape & AccessActionShape>;
            }>(`/workflows/${id}/`)
          : undefined;
      if (current) {
        // Paperless updates whatever action or trigger id it is given, whichever workflow it belongs to
        // (they can be shared): only this workflow's own ids may be sent.
        for (const action of data.actions ?? []) {
          if (action.id != null && !current.actions.some((a) => a.id === action.id)) {
            throw new Error(`Action ${action.id} belongs to another workflow; edit that workflow, or omit the id to add a new action.`);
          }
        }
        for (const trigger of data.triggers ?? []) {
          if (trigger.id != null && !(current.triggers ?? []).some((t) => t.id === trigger.id)) {
            throw new Error(`Trigger ${trigger.id} belongs to another workflow; edit that workflow, or omit the id to add a new trigger.`);
          }
        }
      }
      if (current && data.actions && asksOnActions) {
        const storedAction = (action: { id?: number | null }) =>
          action.id == null ? undefined : current.actions.find((a) => a.id === action.id);
        const actions = data.actions.map((action) => {
          const stored = storedAction(action);
          refuseForeignSettingsIds(action, stored);
          refuseMisplacedSettings(action, stored);
          // Settings sent without their id make Paperless create a fresh row and reset every omitted field.
          for (const field of ["webhook", "email"] as const) {
            const keptId = stored?.[field]?.id;
            if (action[field] && action[field]!.id == null && keptId != null) {
              throw new Error(
                `The ${field} settings of action ${action.id} must include their id (${keptId}): without it Paperless creates new settings and resets every field you leave out to its default. Send the action as get_workflow returns it, with your change.`
              );
            }
          }
          const restored = action.webhook
            ? { ...action, webhook: restoreMaskedWebhookValues(action.webhook, stored?.webhook) }
            : action;
          // A mask that found no stored value to take its place (a renamed or new key) would be stored as asterisks.
          refuseMaskedWebhookValues([restored]);
          if (!keepsStoredPasswords(action.passwords)) return restored;
          if (!stored) {
            throw new Error(
              "Masked passwords can only be kept for an existing action — include the action's id from get_workflow, or provide the real passwords."
            );
          }
          return { ...restored, passwords: stored.passwords };
        });
        const risky = data.actions.flatMap((a) => riskyChanges(a, storedAction(a)));
        if (risky.length > 0) {
          const verdict = await approval(ctx, {
            tool: "update_workflow",
            args,
            summary: [`Change workflow ${quoteUntrusted(data.name ?? current.name)}. Its new or changed actions:`, ...risky],
          });
          if (verdict !== "approved") return verdict;
        }
        data.actions = actions;
      }
      const response = await api.request(`/workflows/${id}/`, {
        method: "PATCH",
        body: JSON.stringify(data),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(maskWorkflow(response)) }],
      };
    })
  );

  server.registerTool(
    "delete_workflow",
    {
      description: "⚠️ DESTRUCTIVE: Permanently delete a workflow. Documents it already processed are not changed.",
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
      await api.request(`/workflows/${args.id}/`, { method: "DELETE" });
      return deletedResponse();
    })
  );
}
