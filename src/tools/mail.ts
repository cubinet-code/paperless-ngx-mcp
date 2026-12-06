import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { PaperlessAPI } from "../api/PaperlessAPI";
import { quoteUntrusted, type ApprovalGate } from "../approval";
import { Annotations } from "./utils/annotations";
import { approvalConfirmField, quoteDestination } from "./utils/approvalSummary";
import { isLocalOrPrivateHost } from "./utils/hostAddress";
import { withErrorHandling } from "./utils/middlewares";
import { buildQueryString } from "./utils/queryString";
import { deletedResponse, requireConfirm } from "./utils/responses";
import { paginationFields } from "./utils/schemas";

const mailAccountFields = {
  name: z.string().min(1).max(256),
  imap_server: z.string().max(256),
  imap_port: z.number().int().min(1).max(65535).describe("Usually 993 (SSL) or 143 (STARTTLS / none)"),
  imap_security: z.number().int().min(1).max(3).optional().describe("1=no encryption, 2=SSL, 3=STARTTLS"),
  username: z.string().max(256),
  password: z
    .string()
    .describe("IMAP password or OAuth token. Write-only: Paperless returns it masked as \"**********\" (always 10 asterisks), and sending any all-asterisks value back leaves the stored password unchanged."),
  character_set: z.string().max(256).optional().describe("e.g. UTF-8 (default) or US-ASCII"),
  is_token: z.boolean().optional().describe("true when `password` is an OAuth/app token"),
  account_type: z.number().int().min(1).max(3).optional().describe("1=IMAP, 2=Gmail OAuth, 3=Outlook OAuth"),
  owner: z.number().nullable().optional(),
};

const optionalText = () => z.string().max(256).nullable().optional();

const mailRuleFields = {
  name: z.string().min(1).max(256),
  account: z.number().describe("Mail account ID"),
  enabled: z.boolean().optional(),
  folder: z.string().max(256).optional().describe("IMAP folder (default INBOX); subfolders use the server's delimiter, e.g. INBOX.Invoices"),
  filter_from: optionalText(),
  filter_to: optionalText(),
  filter_subject: optionalText(),
  filter_body: optionalText(),
  filter_attachment_filename_include: optionalText().describe("Only attachments whose whole filename matches, e.g. *.pdf"),
  filter_attachment_filename_exclude: optionalText().describe("Skip attachments whose whole filename matches"),
  maximum_age: z.number().int().min(0).optional().describe("Only mails younger than this many days (default 30)"),
  action: z.number().int().min(1).max(5).optional().describe("What happens to processed mail: 1=delete, 2=move to action_parameter folder, 3=mark as read (default), 4=flag, 5=tag with action_parameter"),
  action_parameter: z.string().nullable().optional(),
  assign_title_from: z.number().int().min(1).max(3).optional().describe("1=mail subject (default), 2=attachment filename, 3=don't assign"),
  assign_tags: z.array(z.number()).optional(),
  assign_correspondent_from: z
    .number()
    .int()
    .min(1)
    .max(4)
    .optional()
    .describe("1=don't assign (default), 2=sender mail address, 3=sender name (falls back to address), 4=the correspondent in assign_correspondent. ⚠️ 2 and 3 CREATE a new correspondent for every distinct sender string — the usual cause of duplicate correspondents. Prefer 4, or 1 plus matching rules on existing correspondents."),
  assign_correspondent: z.number().nullable().optional(),
  assign_document_type: z.number().nullable().optional(),
  assign_owner_from_rule: z.boolean().optional(),
  order: z.number().int().optional().describe("Rules run in ascending order"),
  attachment_type: z.number().int().min(1).max(2).optional().describe("1=attachments only (default), 2=all files including inline"),
  consumption_scope: z.number().int().min(1).max(3).optional().describe("1=attachments only (default), 2=whole mail as .eml, 3=.eml plus attachments as separate documents"),
  pdf_layout: z.number().int().min(0).max(4).optional().describe("Mail-to-PDF layout: 0=system default, 1=text then HTML, 2=HTML then text, 3=HTML only, 4=text only"),
  stop_processing: z.boolean().optional().describe("Skip later rules once this rule queued a document"),
  owner: z.number().nullable().optional(),
};

interface MailAccountTarget {
  name?: string;
  imap_server?: string;
  imap_port?: number;
  imap_security?: number;
  username?: string;
}

const NEEDS_PASSWORD =
  "Changing the mail server, port, security or username needs the account's password in the same call, so a stored password can't be sent to a different server.";
const UNENCRYPTED_REFUSED = "Unencrypted IMAP is only allowed to localhost or a private IP address; use SSL or STARTTLS.";

/** What a prompt about a mail account shows: where Paperless logs in, and as whom. Never the password. */
const describeMailAccount = (account: MailAccountTarget) => [
  `IMAP server ${quoteDestination(`${account.imap_server ?? ""}:${account.imap_port ?? ""}`)}, username ${quoteDestination(account.username ?? "")}`,
];

/** Paperless returns the password masked; an all-asterisk value sent back keeps the stored one. */
const isMaskedPassword = (value: string) => /^\*+$/.test(value);

const isRealPassword = (value: string | undefined) => !!value && !isMaskedPassword(value);

/** Whether `data` points the account's login somewhere other than where `stored` has it. */
const redirectsLogin = (data: MailAccountTarget, stored: MailAccountTarget) =>
  (data.imap_server !== undefined && data.imap_server !== stored.imap_server) ||
  (data.imap_port !== undefined && data.imap_port !== stored.imap_port) ||
  (data.imap_security !== undefined && data.imap_security !== stored.imap_security) ||
  (data.username !== undefined && data.username !== stored.username);

/** Mail rule actions that change the mailbox for good: 1 deletes processed mail, 2 moves it to `action_parameter`. */
const DELETE_MAIL = 1;
const MOVE_MAIL = 2;
const changesMailbox = (action: number | undefined) => action === DELETE_MAIL || action === MOVE_MAIL;

interface MailRuleTarget {
  name?: string;
  account?: number;
  folder?: string;
  action?: number;
  action_parameter?: string | null;
}

/**
 * What a prompt about a delete or move rule shows: what happens to processed mail, in which
 * folder, on which account (name, server, username). The account is read from Paperless.
 */
async function describeMailboxRule(api: PaperlessAPI, rule: MailRuleTarget): Promise<string[]> {
  const account = await api.request<MailAccountTarget>(`/mail_accounts/${rule.account}/`);
  const what =
    rule.action === DELETE_MAIL
      ? "deletes processed mail from the mailbox"
      : `moves processed mail to the folder ${quoteUntrusted(rule.action_parameter ?? "")}`;
  return [
    `Rule ${quoteUntrusted(rule.name ?? "")} ${what}.`,
    `Folder ${quoteUntrusted(rule.folder ?? "INBOX")} of mail account ${quoteUntrusted(account.name ?? String(rule.account))}:`,
    ...describeMailAccount(account),
  ];
}

/** imap_security 1 sends the password unencrypted, which is only acceptable on a local or private network. */
function refuseUnencryptedPublicHost(security: number | undefined, host: string | undefined) {
  if (security === 1 && !isLocalOrPrivateHost(host ?? "")) throw new Error(UNENCRYPTED_REFUSED);
}

export function registerMailTools(
  server: McpServer,
  api: PaperlessAPI,
  approval: ApprovalGate
) {
  server.registerTool(
    "list_mail_accounts",
    {
      description: "List the IMAP accounts Paperless fetches mail from. Passwords are always masked.",
      inputSchema: z.object(paginationFields),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const queryString = buildQueryString(args);
      const response = await api.request(`/mail_accounts/${queryString ? `?${queryString}` : ""}`);
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "get_mail_account",
    {
      description: "Get one mail account by ID (password masked).",
      inputSchema: z.object({ id: z.number() }),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const response = await api.request(`/mail_accounts/${args.id}/`);
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "create_mail_account",
    {
      description: "Create an IMAP account for Paperless to fetch mail from. Nothing is fetched until a mail rule uses the account (create_mail_rule). Check the connection first with test_mail_account. imap_security 1 (no encryption) is only allowed to localhost or a private IP address.",
      inputSchema: z.object({ ...mailAccountFields, confirm: approvalConfirmField }),
      annotations: Annotations.OUTBOUND,
    },
    withErrorHandling(async (args, ctx) => {
      const { confirm, ...account } = args;
      refuseUnencryptedPublicHost(account.imap_security, account.imap_server);
      const verdict = await approval(ctx, {
        tool: "create_mail_account",
        args,
        summary: [`Create mail account ${quoteUntrusted(account.name)} that logs in to:`, ...describeMailAccount(account)],
      });
      if (verdict !== "approved") return verdict;
      const response = await api.request("/mail_accounts/", {
        method: "POST",
        body: JSON.stringify(account),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "update_mail_account",
    {
      description: "Update fields on ONE mail account (PATCH — only fields you supply are changed). Omit password to keep the stored one. Changing the server, port, security or username needs the account's password in the same call, so a stored password can't be sent to another server. imap_security 1 (no encryption) is only allowed to localhost or a private IP address.",
      inputSchema: z.object({
        id: z.number(),
        ...z.object(mailAccountFields).partial().shape,
        confirm: approvalConfirmField,
      }),
      annotations: Annotations.OUTBOUND,
    },
    withErrorHandling(async (args, ctx) => {
      const { id, confirm, ...data } = args;
      // Where Paperless logs in and as whom: changing any of it asks first.
      const newPassword = isRealPassword(data.password);
      const loginTouched =
        data.imap_server !== undefined || data.imap_port !== undefined || data.imap_security !== undefined || data.username !== undefined;
      if (newPassword || loginTouched) {
        const stored = await api.request<MailAccountTarget & { name?: string }>(`/mail_accounts/${id}/`);
        // Refusals come before the prompt: a stored password never goes to a changed login unasked-for.
        if (redirectsLogin(data, stored) && !isRealPassword(data.password)) throw new Error(NEEDS_PASSWORD);
        // Also for a newly typed password: it must never go over plaintext to a public host.
        if (newPassword || data.imap_security !== undefined || data.imap_server !== undefined) {
          refuseUnencryptedPublicHost(data.imap_security ?? stored.imap_security, data.imap_server ?? stored.imap_server);
        }
        if (newPassword || redirectsLogin(data, stored)) {
          const verdict = await approval(ctx, {
            tool: "update_mail_account",
            args,
            summary: [
              `Change the login of mail account ${quoteUntrusted(stored.name ?? String(id))}${newPassword ? ", including its password" : ""}. Paperless will log in to:`,
              ...describeMailAccount({ ...stored, ...data }),
            ],
          });
          if (verdict !== "approved") return verdict;
        }
      }
      const response = await api.request(`/mail_accounts/${id}/`, {
        method: "PATCH",
        body: JSON.stringify(data),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "delete_mail_account",
    {
      description: "⚠️ DESTRUCTIVE: Permanently delete a mail account and stop fetching from it. Mail rules using it are deleted too. Already-imported documents are not affected.",
      inputSchema: z.object({
        id: z.number(),
        confirm: z.boolean().describe("Must be true to confirm this destructive operation"),
      }),
      annotations: Annotations.DELETE,
    },
    withErrorHandling(async (args) => {
      requireConfirm(args.confirm);
      await api.request(`/mail_accounts/${args.id}/`, { method: "DELETE" });
      return deletedResponse();
    })
  );

  server.registerTool(
    "test_mail_account",
    {
      description: "Test IMAP connection settings without saving them. Pass the full account fields. To test a SAVED account, pass its `id` together with the masked password exactly as get_mail_account returns it (all asterisks) — Paperless then uses the stored password (without `id` it would try the literal asterisks and report a login failure); that check runs without an approval prompt. Any other test (no `id`, a typed password, or a changed server, port, security or username) sends a login attempt to the given server and asks for approval first. With `id`, a different server, port, security or username needs the real password, not the mask. imap_security 1 (no encryption) is only allowed to localhost or a private IP address. Note: Paperless answers an unreachable server or refused connection with a bare HTTP 500 rather than a message — treat a 500 as 'could not connect'.",
      inputSchema: z.object({
        id: z.number().optional().describe("ID of a saved account whose stored password should be used"),
        ...mailAccountFields,
        confirm: approvalConfirmField,
      }),
      annotations: Annotations.OUTBOUND,
    },
    withErrorHandling(async (args, ctx) => {
      const { confirm, ...account } = args;
      refuseUnencryptedPublicHost(account.imap_security, account.imap_server);
      // With an id, Paperless swaps a masked password for the stored one: only for the stored login.
      let savedLogin = false;
      if (account.id !== undefined) {
        const stored = await api.request<MailAccountTarget>(`/mail_accounts/${account.id}/`);
        if (redirectsLogin(account, stored) && !isRealPassword(account.password)) throw new Error(NEEDS_PASSWORD);
        if (isRealPassword(account.password)) {
          refuseUnencryptedPublicHost(account.imap_security ?? stored.imap_security, account.imap_server);
        }
        savedLogin = !isRealPassword(account.password) && !redirectsLogin(account, stored);
      }
      // Anything but the saved login sends agent-chosen credentials to an agent-chosen server,
      // where the username or password could carry document text: a person decides.
      if (!savedLogin) {
        const verdict = await approval(ctx, {
          tool: "test_mail_account",
          args,
          summary: [
            "Test a mail login. Paperless sends a login attempt (username and password) to:",
            ...describeMailAccount(account),
          ],
        });
        if (verdict !== "approved") return verdict;
      }
      const response = await api.request("/mail_accounts/test/", {
        method: "POST",
        body: JSON.stringify(account),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "process_mail_account",
    {
      description: "Fetch mail for one account now and run its rules, instead of waiting for the schedule. Runs in the background; see list_tasks with task_type mail_fetch.",
      inputSchema: z.object({ id: z.number() }),
      annotations: Annotations.OUTBOUND,
    },
    withErrorHandling(async (args) => {
      const response = await api.request(`/mail_accounts/${args.id}/process/`, {
        method: "POST",
      });
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "list_mail_rules",
    {
      description: "List mail rules: which mails Paperless imports from which account, and how it assigns title, tags, correspondent and document type.",
      inputSchema: z.object(paginationFields),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const queryString = buildQueryString(args);
      const response = await api.request(`/mail_rules/${queryString ? `?${queryString}` : ""}`);
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "get_mail_rule",
    {
      description: "Get one mail rule by ID.",
      inputSchema: z.object({ id: z.number() }),
      annotations: Annotations.READ,
    },
    withErrorHandling(async (args) => {
      const response = await api.request(`/mail_rules/${args.id}/`);
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "create_mail_rule",
    {
      description: "Create a mail rule on a mail account: which folder and mails to consider, which attachments to import, and what to assign to the resulting documents. A rule whose action deletes (1) or moves (2) processed mail asks for approval first.",
      inputSchema: z.object({ ...mailRuleFields, confirm: approvalConfirmField }),
      annotations: Annotations.OUTBOUND_DESTRUCTIVE,
    },
    withErrorHandling(async (args, ctx) => {
      const { confirm, ...rule } = args;
      // Deleting or moving mail empties the mailbox the next time mail is fetched: a person decides.
      if (changesMailbox(rule.action)) {
        const verdict = await approval(ctx, {
          tool: "create_mail_rule",
          args,
          summary: ["Create a mail rule that changes the mailbox:", ...(await describeMailboxRule(api, rule))],
        });
        if (verdict !== "approved") return verdict;
      }
      const response = await api.request("/mail_rules/", {
        method: "POST",
        body: JSON.stringify(rule),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "update_mail_rule",
    {
      description: "Update fields on ONE mail rule (PATCH — only fields you supply are changed). E.g. switch assign_correspondent_from to 4 to stop creating a correspondent per sender. Changing the action to delete (1) or move (2), or changing the account, folder or target folder of such a rule, asks for approval first.",
      inputSchema: z.object({ id: z.number(), ...z.object(mailRuleFields).partial().shape, confirm: approvalConfirmField }),
      annotations: Annotations.OUTBOUND_DESTRUCTIVE,
    },
    withErrorHandling(async (args, ctx) => {
      const { id, confirm, ...data } = args;
      // Only edits that decide which mailbox gets emptied, and how, need the stored rule.
      if ([data.action, data.account, data.folder, data.action_parameter].some((v) => v !== undefined)) {
        const stored = await api.request<MailRuleTarget>(`/mail_rules/${id}/`);
        const after: MailRuleTarget = { ...stored, ...Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)) };
        const differs = (field: keyof MailRuleTarget) => data[field] !== undefined && data[field] !== stored[field];
        const asks =
          changesMailbox(after.action) &&
          (differs("action") || differs("account") || differs("folder") || (after.action === MOVE_MAIL && differs("action_parameter")));
        if (asks) {
          const verdict = await approval(ctx, {
            tool: "update_mail_rule",
            args,
            summary: ["Change a mail rule so it changes the mailbox:", ...(await describeMailboxRule(api, after))],
          });
          if (verdict !== "approved") return verdict;
        }
      }
      const response = await api.request(`/mail_rules/${id}/`, {
        method: "PATCH",
        body: JSON.stringify(data),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    })
  );

  server.registerTool(
    "delete_mail_rule",
    {
      description: "⚠️ DESTRUCTIVE: Permanently delete a mail rule. Already-imported documents are not affected.",
      inputSchema: z.object({
        id: z.number(),
        confirm: z.boolean().describe("Must be true to confirm this destructive operation"),
      }),
      annotations: Annotations.DELETE,
    },
    withErrorHandling(async (args) => {
      requireConfirm(args.confirm);
      await api.request(`/mail_rules/${args.id}/`, { method: "DELETE" });
      return deletedResponse();
    })
  );
}
