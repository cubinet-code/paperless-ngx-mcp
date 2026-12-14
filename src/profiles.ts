import type { McpServer } from "@modelcontextprotocol/server";

/**
 * How much of Paperless the agent may use: `read` only reads, `organize` adds
 * everyday filing, `full` is everything (outbound, destructive and admin tools).
 */
export type Profile = "read" | "organize" | "full";

const RANK: Record<Profile, number> = { read: 0, organize: 1, full: 2 };

/**
 * Reads PAPERLESS_PROFILE / --profile, ignoring case and surrounding spaces.
 * Unset or blank means `full`; anything but the three names is refused.
 */
export function parseProfile(value: string | undefined): Profile {
  const profile = value?.trim().toLowerCase();
  if (!profile || profile === "full") return "full";
  if (profile === "read" || profile === "organize") return profile;
  throw new Error(`PAPERLESS_PROFILE / --profile must be "read", "organize" or "full", not ${JSON.stringify(value)}.`);
}

/** Whether `active` includes everything `required` does. */
export const profileIncludes = (active: Profile, required: Profile) => RANK[active] >= RANK[required];

/**
 * The lowest profile each tool is registered in. A new tool must be added
 * here: a test fails until it is, so it can't silently land in `read`.
 */
export const TOOL_PROFILES: Record<string, Profile> = {
  // Reads: everything that only reads Paperless data.
  download_document: "read",
  download_documents_bulk: "read",
  get_correspondent: "read",
  get_custom_field: "read",
  get_document: "read",
  get_document_content: "read",
  get_document_history: "read",
  get_document_metadata: "read",
  get_document_page_image: "read",
  get_document_preview: "read",
  get_document_suggestions: "read",
  get_document_thumbnail: "read",
  get_document_type: "read",
  get_filing_options: "read",
  get_mail_account: "read",
  get_mail_rule: "read",
  get_next_asn: "read",
  get_ocr_template: "read",
  get_release_notes: "read",
  get_saved_view: "read",
  get_share_link: "read",
  get_share_link_bundle: "read",
  get_statistics: "read",
  get_storage_path: "read",
  get_system_status: "read",
  get_tag: "read",
  get_task_status_counts: "read",
  get_task_summary: "read",
  get_workflow: "read",
  get_workflow_action: "read",
  get_workflow_trigger: "read",
  list_active_tasks: "read",
  list_correspondents: "read",
  list_custom_fields: "read",
  list_document_notes: "read",
  list_document_share_links: "read",
  list_document_types: "read",
  list_documents: "read",
  list_mail_accounts: "read",
  list_mail_rules: "read",
  list_ocr_templates: "read",
  list_saved_views: "read",
  list_share_link_bundles: "read",
  list_share_links: "read",
  list_storage_paths: "read",
  list_tags: "read",
  list_tasks: "read",
  list_trash: "read",
  list_workflow_actions: "read",
  list_workflow_triggers: "read",
  list_workflows: "read",
  search_autocomplete: "read",
  search_documents: "read",
  test_ocr_template_zone: "read",
  test_storage_path: "read",

  // Everyday filing. edit_documents_bulk and update_document narrow themselves
  // further in this profile (ORGANIZE_BULK_METHODS, no owner).
  acknowledge_tasks: "organize",
  create_correspondent: "organize",
  create_custom_field: "organize",
  create_document_note: "organize",
  create_document_type: "organize",
  create_ocr_template: "organize",
  create_saved_view: "organize",
  create_storage_path: "organize",
  create_tag: "organize",
  edit_documents_bulk: "organize",
  merge_documents_as_versions: "organize",
  post_document: "organize",
  restore_from_trash: "organize",
  run_zone_ocr: "organize",
  update_correspondent: "organize",
  update_custom_field: "organize",
  update_document: "organize",
  update_document_type: "organize",
  update_document_version: "organize",
  update_ocr_template: "organize",
  update_saved_view: "organize",
  update_storage_path: "organize",
  update_tag: "organize",
  upload_document_version: "organize",

  // Outbound, destructive and admin tools.
  create_mail_account: "full",
  create_mail_rule: "full",
  create_share_link: "full",
  create_share_link_bundle: "full",
  create_workflow: "full",
  create_workflow_action: "full",
  create_workflow_trigger: "full",
  delete_correspondent: "full",
  delete_custom_field: "full",
  delete_document: "full",
  delete_document_note: "full",
  delete_document_type: "full",
  delete_document_version: "full",
  delete_mail_account: "full",
  delete_mail_rule: "full",
  delete_ocr_template: "full",
  delete_saved_view: "full",
  delete_share_link: "full",
  delete_share_link_bundle: "full",
  delete_storage_path: "full",
  delete_tag: "full",
  delete_workflow: "full",
  delete_workflow_action: "full",
  delete_workflow_trigger: "full",
  edit_correspondents_bulk: "full",
  edit_custom_fields_bulk: "full",
  edit_document_types_bulk: "full",
  edit_tags_bulk: "full",
  email_document: "full",
  empty_trash: "full",
  get_document_ai_suggestions: "full",
  process_mail_account: "full",
  rebuild_share_link_bundle: "full",
  test_mail_account: "full",
  update_mail_account: "full",
  update_mail_rule: "full",
  update_workflow: "full",
  update_workflow_action: "full",
  update_workflow_trigger: "full",
};

/**
 * The `edit_documents_bulk` methods the `organize` profile allows, each with
 * the parameters of its own that it may carry. Every other method needs `full`.
 */
export const ORGANIZE_BULK_FIELDS: Readonly<Record<string, readonly string[]>> = {
  set_correspondent: ["correspondent"],
  set_document_type: ["document_type"],
  set_storage_path: ["storage_path"],
  add_tag: ["tag"],
  remove_tag: ["tag"],
  modify_tags: ["add_tags", "remove_tags"],
  modify_custom_fields: ["add_custom_fields", "remove_custom_fields"],
  rotate: ["degrees"],
  // remote_ocr: true is refused separately; false only says "use the local engine".
  reprocess: ["remote_ocr"],
};

export const ORGANIZE_BULK_METHODS: readonly string[] = Object.keys(ORGANIZE_BULK_FIELDS);

/** `edit_documents_bulk` inputs that choose the documents (or guard the call) rather than the change; allowed with any method. */
export const BULK_SELECTION_FIELDS: readonly string[] = ["method", "documents", "all", "filters", "excluded_documents", "confirm"];

/** The refusal for something the active profile doesn't allow; names the setting that changes it. */
export const profileRefusal = (profile: Profile, what: string) =>
  new Error(
    `${what} isn't allowed in the "${profile}" access profile. To allow it, set PAPERLESS_PROFILE=full (or --profile full; Claude Desktop: the extension's Profile setting). Nothing was changed.`
  );

/**
 * A view of `server` that skips registering tools above `profile`, so the
 * agent never sees them. A tool missing from TOOL_PROFILES counts as `full`.
 */
export function restrictToProfile(server: McpServer, profile: Profile): McpServer {
  if (profile === "full") return server;
  return new Proxy(server, {
    get(target, prop) {
      if (prop === "registerTool") {
        return (name: string, ...rest: unknown[]) =>
          profileIncludes(profile, TOOL_PROFILES[name] ?? "full")
            ? (target.registerTool as (...args: unknown[]) => unknown)(name, ...rest)
            : undefined;
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
