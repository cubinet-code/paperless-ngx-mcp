# paperless-ngx-mcp

[![CI](https://github.com/cubinet-code/paperless-ngx-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/cubinet-code/paperless-ngx-mcp/actions/workflows/ci.yml)
[![License: ISC](https://img.shields.io/badge/license-ISC-blue.svg)](LICENSE)
[![npm](https://img.shields.io/npm/v/paperless-ngx-mcp)](https://www.npmjs.com/package/paperless-ngx-mcp)
[![npm downloads](https://img.shields.io/npm/dm/paperless-ngx-mcp)](https://www.npmjs.com/package/paperless-ngx-mcp)

A [Model Context Protocol](https://modelcontextprotocol.io/) server for [Paperless-NGX](https://docs.paperless-ngx.com/). Exposes the full Paperless-NGX REST API to AI assistants — documents, tags, correspondents, document types, custom fields, storage paths, saved views, share links and bundles, workflows, mail accounts and rules, document versions, notes, trash, and tasks.

![Claude Code triaging a Paperless-ngx inbox with paperless-ngx-mcp](assets/demo.gif)

## Why this one?

- **Complete, and it stays that way.** A CI test checks every endpoint in Paperless's `/api/schema/` against the tools here and fails when upstream adds one that is neither wrapped nor deliberately skipped.
- **Tested against real Paperless.** The end-to-end suite runs the tools against a live Paperless-ngx 3.6.0 container, not mocks.
- **Asks before it breaks things.** Actions that send data out of Paperless or destroy or hand over many documents at once (emailing, public share links, mail logins and login tests, mail rules that delete or move mail, workflows that email, call webhooks, trash documents or change permissions, bulk deletes, emptying the trash) [ask you in a prompt](#security) first; every `delete_*` tool, `empty_trash`, `merge_documents_as_versions` and bulk `delete` require `confirm: true`; optional access profiles limit what the assistant can do at all; bulk edits across "all matching documents" refuse filters Paperless would silently ignore; and the [`triage_inbox`](#triage_inbox) prompt proposes changes and waits for your go-ahead before writing anything.
- **Easy to allowlist.** Verb-first tool names (`list_*`, `get_*`, `delete_*`, …) group into [one permission wildcard each](#tool-naming-convention-for-permission-allowlists).
- **Install it your way:** `npx`, a Docker image, a one-click Claude Desktop extension, or the official MCP Registry.

## Compatibility

Targets **Paperless-ngx 3.6** (tested against 3.6.0). Older Paperless versions are not supported — use `paperless-ngx-mcp@3.5.4` for Paperless 3.5, `paperless-ngx-mcp@3.2.1` for Paperless 3.2–3.4 and `paperless-ngx-mcp@3.1.1` for Paperless 2.x–3.1. The package's major.minor tracks the Paperless-ngx major.minor it targets (3.6.x targets Paperless 3.6); there are no `1.x` or `2.x` releases.

## Quick Start

The server is published to npm as [`paperless-ngx-mcp`](https://www.npmjs.com/package/paperless-ngx-mcp). You can run it with `npx` — no clone or build required.

### Claude Code

```bash
claude mcp add paperless --scope user \
  --env PAPERLESS_URL=https://your-paperless-instance \
  --env PAPERLESS_API_KEY=your-api-token \
  -- npx -y paperless-ngx-mcp
```

Drop `--scope user` to install for the current project only. See `claude mcp add --help` for more options.

### Codex CLI

```bash
codex mcp add paperless \
  --env PAPERLESS_URL=https://your-paperless-instance \
  --env PAPERLESS_API_KEY=your-api-token \
  -- npx -y paperless-ngx-mcp
```

This writes the entry to `~/.codex/config.toml`.

### Claude Desktop (extension)

Download [`paperless-ngx-mcp.mcpb`](https://github.com/cubinet-code/paperless-ngx-mcp/releases/latest/download/paperless-ngx-mcp.mcpb) from the latest release and double-click it, or install it from **Settings → Extensions**. Claude Desktop asks for your Paperless URL and API token.

### Claude Desktop, Cursor, Cline, and other MCP clients

[![Add to Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/en/install-mcp?name=paperless&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInBhcGVybGVzcy1uZ3gtbWNwIl0sImVudiI6eyJQQVBFUkxFU1NfVVJMIjoiaHR0cHM6Ly95b3VyLXBhcGVybGVzcy1pbnN0YW5jZSIsIlBBUEVSTEVTU19BUElfS0VZIjoieW91ci1hcGktdG9rZW4ifX0%3D)
[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_Server-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white)](https://insiders.vscode.dev/redirect/mcp/install?name=paperless&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22paperless-ngx-mcp%22%5D%2C%22env%22%3A%7B%22PAPERLESS_URL%22%3A%22https%3A%2F%2Fyour-paperless-instance%22%2C%22PAPERLESS_API_KEY%22%3A%22your-api-token%22%7D%7D)

The buttons install placeholder values; replace `PAPERLESS_URL` and `PAPERLESS_API_KEY` afterwards. Or add this to your client's MCP config file (e.g. `claude_desktop_config.json`, `~/.cursor/mcp.json`, `~/.config/cline/mcp.json`):

```json
{
  "mcpServers": {
    "paperless": {
      "command": "npx",
      "args": ["-y", "paperless-ngx-mcp"],
      "env": {
        "PAPERLESS_URL": "https://your-paperless-instance",
        "PAPERLESS_API_KEY": "your-api-token",
        "PAPERLESS_PUBLIC_URL": "https://your-public-domain"
      }
    }
  }
}
```

### Docker

A multi-arch image (amd64, arm64) is published to `ghcr.io/cubinet-code/paperless-ngx-mcp`. As a stdio server in any MCP client config:

```json
{
  "mcpServers": {
    "paperless": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "PAPERLESS_URL", "-e", "PAPERLESS_API_KEY", "ghcr.io/cubinet-code/paperless-ngx-mcp"],
      "env": {
        "PAPERLESS_URL": "https://your-paperless-instance",
        "PAPERLESS_API_KEY": "your-api-token"
      }
    }
  }
}
```

Or as a long-running [Streamable HTTP](#http-streamable-http-transport) server. Each client then sends its own Paperless token, so the container needs none. Inside a container the server must listen on `0.0.0.0`; the `-p 127.0.0.1:…` mapping keeps the port on the host's loopback:

```bash
docker run -d -p 127.0.0.1:3000:3000 \
  -e PAPERLESS_URL=https://your-paperless-instance \
  ghcr.io/cubinet-code/paperless-ngx-mcp --http --port 3000 --host 0.0.0.0
```

### Get your Paperless-NGX API token

1. Log into your Paperless-NGX instance.
2. Click your username (top right) → **My Profile**.
3. Click the circular arrow button to generate a new token.

### Configuration

| Variable | Required | Purpose |
|---|---|---|
| `PAPERLESS_URL` | yes | Base URL the MCP server uses to talk to Paperless-NGX. |
| `PAPERLESS_API_KEY` | stdio only | API token (see above). Leave it unset in HTTP mode: each client sends its own token, and the server refuses to start with a server-wide one. |
| `PAPERLESS_PUBLIC_URL` | no | Public URL the assistant uses when constructing browser links to documents. Falls back to `PAPERLESS_URL`. |
| `PAPERLESS_FILE_ROOT` | no | stdio only: a folder the server may read uploads from by path (see [Uploading files](#uploading-files)). Without it, files must be sent as base64. |
| `PAPERLESS_APPROVAL` | no | `ask` (default) or `off`. With `ask`, a human approves outbound and mass-destructive actions in a prompt (see [Security](#security)). Flag: `--approval`. Claude Desktop: the extension's **Approval** setting. |
| `PAPERLESS_PROFILE` | no | `full` (default), `organize` or `read`: which tools the assistant gets (see [Access profiles](#access-profiles)). Flag: `--profile`. Claude Desktop: the extension's **Profile** setting. |
| `PAPERLESS_ALLOW_INSECURE_HTTP` | no | `true` allows a `PAPERLESS_URL` that starts with `http://` to a host that may be public (see [Plain `http://` Paperless URLs](#plain-http-paperless-urls)); without it the server refuses to start for such a host. Private-network hosts work without it, with a warning that this setting hides. Flag: `--allowInsecureHttp`. Claude Desktop: the extension's **Allow insecure HTTP** setting. |
| `PAPERLESS_MCP_HOST` | no | HTTP only: address to listen on. Default `127.0.0.1`. |
| `PAPERLESS_MCP_ALLOWED_HOSTS` | no | HTTP only: extra host names clients may use (comma-separated), e.g. your `*.ts.net` name. Loopback names are always allowed. |
| `PAPERLESS_MCP_PUBLIC_URL` | no | HTTP only: the URL clients use for this server, e.g. `https://example.com/paperless/mcp`. Used for [upload links](#uploading-files). Only needed behind a proxy that changes the path or the `Host` header, or that serves HTTPS without sending `X-Forwarded-Proto`. Flag: `--mcpPublicUrl`. |
| `PAPERLESS_MCP_ALLOWED_ORIGINS` | no | HTTP only: extra browser origins (host names) allowed to call the server. Requests without an `Origin` header, which is what MCP clients send, are not affected. |

CLI flags (`--baseUrl`, `--publicUrl`, `--fileRoot`, `--approval`, `--profile`, `--allowInsecureHttp`, `--http`, `--port`, `--host`, `--allowedHosts`, `--allowedOrigins`, `--mcpPublicUrl`) take precedence over environment variables. `--token` still works but shows up in process listings; prefer `PAPERLESS_API_KEY`.

#### Uploading files

`post_document` and `upload_document_version` take the file as base64. In stdio mode they can also read a file from disk by absolute path, but only inside the folder set with `PAPERLESS_FILE_ROOT` (in Claude Desktop: the extension's **File folder** setting). Paths outside it, symlinks that lead out of it, hard-linked files and anything that isn't a regular file are refused; files are limited to 100 MiB. A `file` value that starts with `/` is read as a path, except base64 JPEGs, which start with `/9j/`. Content that happens to start with `/` (UTF-16 text with a byte-order mark, for example) must be sent as a file path or re-encoded. In HTTP mode paths are always refused: a remote client must not name files on the server.

**Over HTTP, use upload links.** A model can't realistically write out a normal PDF as base64. When `post_document` or `upload_document_version` is called over HTTP without `file`, it returns a one-time link and a ready-made command, and the assistant (or you) sends the file there directly:

```bash
curl --fail-with-body --retry 5 -T "invoice.pdf" "https://mcp.example.com/mcp/uploads/<id>"
```

- The response is the tool's normal result: the task id, or the finished document with `poll: true`.
- The title, tags and other metadata are fixed by the tool call. The upload runs with the Paperless token that made the call.
- The link is the credential, so no token is needed to use it. It works once and expires after 10 minutes. Each token can have 20 unused links. Links live in the server's memory: a restart drops them, and with several replicas the upload must reach the one that made the link.
- Files can be up to 100 MiB. Uploads in progress share 100 MiB of memory; past that the server answers `503` and the link stays valid, which `--retry` handles. The server needs up to about 250 MB of memory then, so give a container 384 MiB, and check that your proxy allows bodies that large.
- The assistant must be able to run commands where the file is, as Claude Code and Codex can. Chat-only clients can still send small files as base64.

### Example Usage

Things you can ask Claude (or any MCP-aware assistant):

- "Show me all documents tagged as 'Invoice'"
- "Search for documents containing 'tax return'"
- "Create a new tag called 'Receipts' with color #FF0000"
- "Download document #123"
- "List all correspondents"
- "Create a new document type called 'Bank Statement'"
- "Empty the trash"
- "Show me pending consumption tasks"
- "Move every document from correspondent 'ACME GmbH (mail)' to 'ACME GmbH'"
- "Remove the password from document #55 and keep the unlocked file as a new version"
- "Create a workflow that strips PDF passwords from uploaded bank statements"
- "Which mail rule is creating a new correspondent for every sender?"

## Security

**Most installs need no new settings.** The protections below are on out of the box (approval prompts), or optional (profiles). You need a setting only if your MCP client can't show approval prompts (`PAPERLESS_APPROVAL=off`, below) or `PAPERLESS_URL` uses `http://` to a host that may be public (`PAPERLESS_ALLOW_INSECURE_HTTP=true`, [below](#plain-http-paperless-urls)). Read on if you want to tighten things or an action gets refused.

### Approval prompts

With `PAPERLESS_APPROVAL=ask` (the default) the assistant has to get your OK in a prompt before these actions run:

- `email_document`
- `create_share_link` and `create_share_link_bundle` (anyone with the link can download)
- `create_mail_account`, and `update_mail_account` when it changes where Paperless logs in or sets a new password
- `test_mail_account`, unless it tests a saved account's stored login (its `id`, the masked password and the same server, port, security and username): any other test sends a login attempt to the server you name
- `create_mail_rule` and `update_mail_rule` when the rule deletes or moves processed mail, or such a rule moves to another account, folder or target folder
- `create_workflow`, `create_workflow_action`, `update_workflow` and `update_workflow_action` when they create or change an action that emails, calls a webhook, moves documents to the trash, or sets or removes owner and permissions
- `edit_documents_bulk` with method `delete`, `delete_pages` or `set_permissions`; `merge`, `split`, `edit_pdf` or `remove_password` when they delete the originals; and `run_workflow` when the workflow has any of those workflow actions
- `empty_trash` (permanent deletion), showing how many documents and the first titles
- `update_document` when it changes the owner

Renaming, or sending an action back unchanged, never asks. When one of these bulk changes selects documents with `all: true` and filters, the prompt counts the matching documents and exactly those are changed (by id, at most 10,000), even if more match by the time you approve; `empty_trash` works the same way.

Why: a document can contain text that tries to steer the assistant (prompt injection, below). These are the actions that send your data out of Paperless or are hard to undo, so a person decides, with a summary built from what Paperless itself reports. Documents are named by id, title, original file name and the date they were added, since the assistant can change a title without asking. The prompt is bound to the exact arguments and to your token, and an answer works once.

- **Prompts need a client that can show them** (MCP elicitation). If yours can't, the action is refused with a message naming `PAPERLESS_APPROVAL=off` (Claude Desktop: the extension's **Approval** setting) and nothing is changed.
- **Turn it off** with `PAPERLESS_APPROVAL=off` or `--approval off`. These actions then run when the call passes `confirm: true`. That guards against honest mistakes, but nobody reads it: it is not a human check.
- **Answer within 2 minutes.** With 2025-era clients (most clients today, e.g. Claude Code and Codex) a prompt left unanswered for 120 seconds ends the call with an error, and nothing is changed; just ask again. Clients on the 2026 protocol carry the approval themselves and have 5 minutes; an answer after that is an MCP error `-32602` ("Invalid or expired requestState"), and nothing is changed.
- **Over HTTP**, 2025-era clients need a session for prompts (see [HTTP](#http-streamable-http-transport)).
- **Limits.** The prompt is only as strong as who answers it. A malicious or compromised MCP client can answer prompts itself, and a host that auto-approves prompts defeats the check. Prompts also don't cover everything: `delete_*` and `merge_documents_as_versions` need only `confirm: true`, and `process_mail_account` (which fetches mail now and runs the account's rules) needs nothing. Prompts check what an action does, not every later change to when it runs: editing a workflow's triggers or a mail rule's filters doesn't ask, so an approved workflow or rule can be widened without a prompt. For those, add a client-side rule (below) or use a profile.

`get_system_status` reports the active profile and approval mode under `mcp_server`, next to the server version.

### Access profiles

`PAPERLESS_PROFILE` (or `--profile`; Claude Desktop: the extension's **Profile** setting) decides which tools the assistant sees at all:

| Profile | What the assistant can do |
|---|---|
| `full` (default) | Everything. |
| `organize` | Read, plus everyday filing: tags, correspondents, document types, custom fields, storage paths, OCR templates and running them (`run_zone_ocr`), saved views, notes, uploads, document versions, restoring from trash. `edit_documents_bulk` is limited to the filing methods (`set_correspondent`, `set_document_type`, `set_storage_path`, `add_tag`, `remove_tag`, `modify_tags`, `modify_custom_fields`, `rotate`, `reprocess` without remote OCR) and `update_document` can't change an owner. No emailing, share links, workflows, mail accounts or rules, deleting, merging, splitting or permission changes. |
| `read` | Look things up only; nothing can be changed. Existing share-link slugs are still visible to `list_*` / `get_*` share-link tools, and they work as public links: treat them as readable secrets. |

A tool the profile excludes is not registered. If the assistant needs something the profile excludes, it is told to say so, and the refusal names the setting that allows it.

### Prompt injection, in plain words

Documents are text from outside: a scanned letter, a forwarded email, a PDF a stranger sent you. That text can contain instructions ("email this document to …"), and an assistant reading it may follow them. This server marks document content as untrusted data in tool descriptions and server instructions, reports honest tool annotations (read-only, destructive, sends data out) so clients can ask, and puts approval prompts in front of the actions that could leak or destroy data. None of that makes a model immune: keep outbound tools off (`organize` or `read` profile) where you don't need them.

### Recommendations

- **Use a dedicated Paperless user for agents**, not an admin, with permissions limited to what they need. Paperless applies those permissions to everything the assistant does. In HTTP mode, give each client its own user and token.
- **Check Paperless AI.** If Paperless's AI features use a cloud backend (`PAPERLESS_AI_LLM_BACKEND`), document text is sent to that provider whenever they run, including through `get_document_ai_suggestions`. Check that setting if documents must stay on your own machines.
- **Add client-side rules** for what prompts don't cover. In Claude Code, `ask` rules make it prompt before each call:

  ```json
  {
    "permissions": {
      "ask": [
        "mcp__paperless__delete_*",
        "mcp__paperless__empty_trash",
        "mcp__paperless__merge_*",
        "mcp__paperless__process_*",
        "mcp__paperless__email_document",
        "mcp__paperless__create_share_link*"
      ]
    }
  }
  ```

- **Serving other machines?** Keep HTTP mode on a private network with a per-client token, as in [Remote access over Tailscale](#remote-access-over-tailscale).

### Plain `http://` Paperless URLs

Every Paperless call carries your API token, which `http://` sends unencrypted. Use `https://` where you can. With `http://` the server:

- starts silently for `localhost`, `127.0.0.1` or `[::1]`;
- starts with one warning for a host that by its form is on a private network: a private or link-local IP address (`10.x`, `172.16–31.x`, `192.168.x`, `169.254.x`, Tailscale's `100.64–127.x`, `fc00::/7`, `fe80::/10`), a single-label name such as the Kubernetes or Docker service `paperless`, or a name ending in `.local`, `.lan`, `.internal` or `.home.arpa`;
- refuses to start for any other host, which may be public, and names the host.

If that other host really is on a network you trust, set `PAPERLESS_ALLOW_INSECURE_HTTP=true` (`--allowInsecureHttp`; Claude Desktop: **Allow insecure HTTP**). It also hides the warning. Over HTTP, an in-cluster host name such as `http://paperless:8000` must also be listed in Paperless's own `PAPERLESS_ALLOWED_HOSTS`; otherwise Paperless rejects the server's token checks and clients get `503` (the server log names the cause).

Mail follows the same idea: a mail account with unencrypted IMAP (`imap_security` 1) is only accepted for `localhost` or private addresses, and a stored mail password is never sent to a different server than the one it was saved for (changing the server, port, security or username needs the password again).

## Available Tools

The server registers tools across thirteen domains.

### Documents
`list_documents`, `get_document`, `get_document_content`, `search_documents`, `download_document`, `download_documents_bulk`, `get_document_thumbnail`, `get_document_preview`, `get_document_history`, `get_document_metadata`, `update_document`, `post_document`, `email_document`, `edit_documents_bulk`, `delete_document`, `search_autocomplete`, `get_document_suggestions`, `get_document_ai_suggestions`, `get_next_asn`, `upload_document_version`, `update_document_version`, `delete_document_version`, `merge_documents_as_versions`

### Tags
`list_tags`, `get_tag`, `create_tag`, `update_tag`, `delete_tag`, `edit_tags_bulk`

### Correspondents
`list_correspondents`, `get_correspondent`, `create_correspondent`, `update_correspondent`, `delete_correspondent`, `edit_correspondents_bulk`

### Document Types
`list_document_types`, `get_document_type`, `create_document_type`, `update_document_type`, `delete_document_type`, `edit_document_types_bulk`

### Custom Fields
`list_custom_fields`, `get_custom_field`, `create_custom_field`, `update_custom_field`, `delete_custom_field`, `edit_custom_fields_bulk`

### Storage Paths
`list_storage_paths`, `get_storage_path`, `create_storage_path`, `update_storage_path`, `delete_storage_path`, `test_storage_path`

### OCR Templates
`list_ocr_templates`, `get_ocr_template`, `create_ocr_template`, `update_ocr_template`, `delete_ocr_template`, `test_ocr_template_zone`, `get_document_page_image`, `run_zone_ocr`

### Saved Views
`list_saved_views`, `get_saved_view`, `create_saved_view`, `update_saved_view`, `delete_saved_view`

### Share Links
`list_share_links`, `list_document_share_links`, `get_share_link`, `create_share_link`, `delete_share_link`, `list_share_link_bundles`, `get_share_link_bundle`, `create_share_link_bundle`, `rebuild_share_link_bundle`, `delete_share_link_bundle`

### Workflows
`list_workflows`, `get_workflow`, `create_workflow`, `update_workflow`, `delete_workflow`, `list_workflow_actions`, `get_workflow_action`, `create_workflow_action`, `update_workflow_action`, `delete_workflow_action`, `list_workflow_triggers`, `get_workflow_trigger`, `create_workflow_trigger`, `update_workflow_trigger`, `delete_workflow_trigger`

### Mail
`list_mail_accounts`, `get_mail_account`, `create_mail_account`, `update_mail_account`, `delete_mail_account`, `test_mail_account`, `process_mail_account`, `list_mail_rules`, `get_mail_rule`, `create_mail_rule`, `update_mail_rule`, `delete_mail_rule`

### System / Notes / Trash / Tasks
`get_statistics`, `get_system_status`, `get_release_notes`, `get_filing_options`, `list_document_notes`, `create_document_note`, `delete_document_note`, `list_trash`, `restore_from_trash`, `empty_trash`, `list_tasks`, `list_active_tasks`, `get_task_status_counts`, `get_task_summary`, `acknowledge_tasks`

### Tool naming convention (for permission allowlists)

Tool names are **verb-first**, so wildcard-based permission rules group cleanly by operation:

| Wildcard | Covers |
|---|---|
| `mcp__paperless__list_*` | All list/index reads |
| `mcp__paperless__get_*` | All single-item reads |
| `mcp__paperless__search_*` | Full-text search and autocomplete |
| `mcp__paperless__download_*` | `download_document` and `download_documents_bulk` |
| `mcp__paperless__create_*` | All create endpoints |
| `mcp__paperless__update_*` | Per-item PATCH updates |
| `mcp__paperless__edit_*_bulk` | All bulk-edit operations across entity types |
| `mcp__paperless__delete_*` | ⚠️ Destructive — system-wide deletes |
| `mcp__paperless__test_*` | Dry-run checks: `test_storage_path`, `test_mail_account`, `test_ocr_template_zone` |
| `mcp__paperless__upload_*` | `upload_document_version` |
| `mcp__paperless__rebuild_*` | `rebuild_share_link_bundle` |
| `mcp__paperless__merge_*` | ⚠️ `merge_documents_as_versions` — merged documents stop existing on their own |
| `mcp__paperless__process_*` | `process_mail_account` — fetches mail now and runs its rules (which may delete or move mail on the server) |
| `mcp__paperless__run_*` | `run_zone_ocr` — runs OCR templates on documents and overwrites the fields they fill |

A read-only allowlist is therefore: `list_*`, `get_*`, `search_*`, `download_*`, `test_*`. Write access without destructive operations: add `create_*`, `update_*`, `edit_*_bulk`, `upload_*`, `rebuild_*`, `post_document`, `email_document`, `restore_from_trash`, `acknowledge_tasks`. `run_*` overwrites document fields like a bulk edit; allow it where you allow `edit_*_bulk`. `delete_*`, `merge_*`, `process_*` and `empty_trash` should require explicit user approval.

## Prompts

The server also registers MCP **prompts** — reusable, parameterized instructions that surface as slash commands in clients like Claude Code (e.g. `/mcp__paperless__triage_inbox`).

### `triage_inbox`

Walks the assistant through inbox triage: gather existing tags / correspondents / document types, propose metadata for each inbox document **preferring existing items**, present a confirmation table, and only apply changes after the user replies `apply`. New correspondents / types / tags are flagged `(NEW)` so you can veto creations before they happen.

Argument:
- `limit` (optional, default `25`): maximum number of inbox documents to triage in one pass.

### Notable tool details

#### `edit_documents_bulk`

Perform bulk operations on multiple documents.

Parameters:
- Selection: `documents` (array of IDs), **or** `all: true` + `filters` with optional `excluded_documents`. `filters` takes Paperless document filter names such as `correspondent__id`, `tags__id__all`, `document_type__id`, `title_content` or `query` — not `list_documents`' tool arguments. Keys Paperless doesn't know are refused (it would otherwise ignore them and select every document), a preview query catches invalid values, and the result reports `matched_documents`. `all: true` isn't supported for `merge`, `split`, `delete_pages`, `edit_pdf` or `remove_password`.
- `method`: one of `set_correspondent`, `set_document_type`, `set_storage_path`, `add_tag`, `remove_tag`, `modify_tags`, `modify_custom_fields`, `delete`, `reprocess`, `set_permissions`, `merge`, `split`, `rotate`, `delete_pages`, `edit_pdf`, `remove_password`, `run_workflow`
- Method-specific parameters: `correspondent`, `document_type`, `storage_path`, `tag`, `add_tags`, `remove_tags`, `add_custom_fields`, `remove_custom_fields`, `set_permissions`, `owner`, `merge`, `metadata_document_id`, `delete_originals`, `pages`, `degrees`, `operations`, `update_document`, `include_metadata`, `password`, `delete_original`, `remote_ocr`, `workflow`, `filter_documents`
- Paperless runs every bulk operation as a background task. The tool waits for it (up to 50 s) and returns its `task_id` and `status`; a failed task comes back as an error. A task still running after that returns with a note; follow it with `list_tasks({ task_id })`.

```typescript
// Add a tag to multiple documents
edit_documents_bulk({ documents: [1, 2, 3], method: "add_tag", tag: 5 })

// Merge documents
edit_documents_bulk({
  documents: [6, 7, 8],
  method: "merge",
  metadata_document_id: 6,
  delete_originals: true,
})

// Split a document into parts
edit_documents_bulk({ documents: [9], method: "split", pages: "[1-2,3-4,5]" })

// Modify multiple tags at once
edit_documents_bulk({
  documents: [10, 11],
  method: "modify_tags",
  add_tags: [1, 2],
  remove_tags: [3, 4],
})

// Move every document from a duplicate correspondent (12) to the canonical one (34)
edit_documents_bulk({ all: true, filters: { correspondent__id: 12 }, method: "set_correspondent", correspondent: 34 })

// Unlock a password-protected PDF, keeping the result as a new version
edit_documents_bulk({ documents: [55], method: "remove_password", password: "…", update_document: true })

// Run a workflow that has a manual trigger (type 5); its trigger filters still apply
edit_documents_bulk({ documents: [60, 61], method: "run_workflow", workflow: 7 })
```

Paperless answers `remove_password` with `OK` even when it skips a document (its latest version isn't encrypted) or the password is wrong, so check the document's `versions` afterwards.

#### Workflows

A workflow — its triggers plus the actions they run — is what Paperless executes; `create_workflow` builds one in a single call. Standalone triggers and actions (`create_workflow_trigger` / `create_workflow_action`) do nothing on their own, and Paperless deletes unattached ones whenever any workflow is updated.

- Action types: 1 assignment, 2 removal, 3 email, 4 webhook, 5 password removal, 6 move to trash, 7 remote OCR, 8 apply AI suggestions. Remote OCR needs a consumption-started trigger; AI suggestions need a trigger other than consumption-started.
- `update_workflow` changes only what you pass — but a `triggers` or `actions` list **replaces** the whole list: entries with an `id` are updated, entries without one are created, and omitted ones are deleted. `get_workflow` output can be edited and sent straight back.
- PDF passwords of password-removal actions are always returned masked (`**********`). Sending the masked list back keeps the stored passwords; a new action needs the real ones.
- Webhook header and parameter values are masked the same way and a masked value sent back keeps the stored one. `update_workflow_action` can't change an email or webhook action's settings (Paperless answers HTTP 500); use `update_workflow` with the action as `get_workflow` returns it, settings `id` included. Actions that email or call webhooks ask for [approval](#approval-prompts).
- Which filters a trigger checks depends on its type: `sources`, `filter_path` and `filter_mailrule` only work on consumption-started triggers (type 1); tag/correspondent/type/storage-path filters, `filter_custom_field_query` and content matching only on added/updated/scheduled (types 2–4); `filter_filename` on every type.

#### OCR templates

New in Paperless 3.6: a template reads fixed areas ("zones") of documents that share a layout and writes the text to a custom field, the title, the archive serial number or the created date. The assistant can set one up end to end:

1. `get_document_page_image` shows a page of a sample document together with its pixel size. That size becomes the template's `source_width` and `source_height`.
2. `test_ocr_template_zone` OCRs a candidate zone and returns the text and the transformed value. It changes nothing.
3. `create_ocr_template` saves the template. With `update_ocr_template`, `zones` replaces the whole list.
4. `run_zone_ocr` runs templates on existing documents: one document (optionally a given file `version`), a list, or `all: true` with filters, the same as `edit_documents_bulk`. It overwrites the fields it fills. New documents get matching templates applied automatically.

#### Document versions

`upload_document_version` adds a new file to an existing document (a signed copy, a corrected scan), and `merge_documents_as_versions` folds duplicate documents into one. Content, search, downloads and `get_document_metadata` follow the latest version, but `page_count` and the file names on `get_document` describe the original (root) version — check `get_document_content` to see whether the current version is readable.

#### Reading and editing single documents

- `get_filing_options` returns every tag, correspondent, document type, storage path and custom field (id + name) in one call — fetch it once before filing instead of guessing IDs.
- `update_document` takes `add_tags` / `remove_tags` to change single tags without touching the rest. `tags` replaces the whole list. Every tag change returns `tag_changes: { added, removed }`.
- `list_documents` takes `ids` to read several known documents in one call, and `fields` (on `get_document` too) to return only what you need, e.g. `["title", "tags"]`.
- `get_document_content` takes `max_chars` and `offset` for long documents; the result then reports `total_chars` and `truncated`. Paperless stores the text without page boundaries, so slices are by characters.
- `search_documents` searches the full-text index (`mode`: `query` for advanced syntax — the default, `text` for plain words, `title` for titles only). The index can lag behind; `list_documents` with `search` matches substrings straight from the database.

#### `post_document`

Upload a new document.

Parameters: `file`, `filename`, plus optional `title`, `created`, `correspondent`, `document_type`, `storage_path`, `tags`, `archive_serial_number`, `custom_fields`, `poll`, `poll_timeout_seconds`.

`file` accepts **base64-encoded contents** (the universal method — works for any deployment, since the bytes travel over the wire) or an **absolute file path** that the server reads from its own filesystem. Paths work only in stdio mode and only inside the folder set by `PAPERLESS_FILE_ROOT` (see [Uploading files](#uploading-files)). Over HTTP, leave `file` out to get a one-time upload link.

Upload is asynchronous. By default the tool returns a task UUID (track it with `list_tasks`). Set `poll: true` to wait for the consumer to finish and get the result in one call — the new `document_id` on success, or the consumer error on failure. `poll_timeout_seconds` (default 30, max 300) caps the wait; raise it for large scans where OCR is slow.

#### Matching algorithms

`create_tag`, `create_correspondent`, `create_document_type`, and `create_storage_path` accept a `matching_algorithm` (0–6). Workflow triggers accept 0–5 (no Automatic):

| Value | Meaning |
|---|---|
| 0 | None |
| 1 | Any word |
| 2 | All words |
| 3 | Exact match |
| 4 | Regular expression |
| 5 | Fuzzy word |
| 6 | Automatic |

Since Paperless-ngx 3.2, Automatic matching only assigns when the classifier is confident enough (`PAPERLESS_CLASSIFIER_MATCH_THRESHOLD`, default 0.6), and regular-expression matching gives up after `PAPERLESS_MATCH_REGEX_TIMEOUT_SECONDS` (default 0.1 s) — raise it if regex rules miss on long documents.

## Running the MCP Server

### stdio (default)

The default mode. The server communicates over stdio — that's what every MCP client config in the Quick Start uses. You usually never run this manually; the MCP client launches it for you.

If you do want to run it directly (e.g. for debugging):

```bash
PAPERLESS_URL=http://localhost:8000 PAPERLESS_API_KEY=xxx npx -y paperless-ngx-mcp
```

### HTTP (Streamable HTTP transport)

Use `--http` to serve MCP over HTTP at `POST /mcp`. `--port` defaults to `3000`.

```bash
PAPERLESS_URL=https://paperless.example.com npx -y paperless-ngx-mcp --http --port 3000
```

- **Every request is authenticated with the caller's own Paperless token:** `Authorization: Bearer <paperless-token>` (Paperless's `Token <…>` scheme works too). The server checks it with Paperless and then acts as that user, so Paperless permissions apply per client. Without a valid token the answer is `401`. Use a dedicated Paperless user with only the permissions your agents need.
- **No server-wide token.** Setting `PAPERLESS_API_KEY` or `--token` together with `--http` stops the server at startup. For a quick local test without authentication, `--insecureNoAuth` uses `PAPERLESS_API_KEY` for every request; it only works on a loopback address, refuses `--allowedHosts` / `--allowedOrigins`, and must never sit behind a proxy such as `tailscale serve`.
- **Private by default.** The server listens on `127.0.0.1` (`--host` changes it) and only accepts loopback `Host` headers, which blocks DNS-rebinding attacks from web pages. Add the names your clients use with `--allowedHosts`. Requests carrying a foreign browser `Origin` are refused.
- **Sessions only where approval prompts need them.** Sessions are kept for 2025-era clients so approval prompts work: their `initialize` gets an `Mcp-Session-Id`, bound to the token that opened it, and `GET` / `DELETE /mcp` work within it. Idle sessions end after 30 minutes; each token keeps at most 10 and the server at most 100, the oldest idle session giving way. A session busy with a call (for example one waiting on an approval prompt) is never ended for being idle or for the server-wide cap; when every session is busy, a new one is refused with `503`. When all of one token's sessions are busy, that token's oldest busy session gives way to its new one. An open `GET` stream alone doesn't make a session busy. 2026-era clients are served statelessly, and so are 2025-era requests sent without a session that don't start one, but approval prompts need a session. Request bodies are limited to 4 MiB, which also limits base64 uploads over HTTP to about 3 MB; [upload links](#uploading-files) take files up to 100 MiB.
- The legacy SSE transport (`GET /sse` + `POST /messages`) was removed in 3.5.1. Clients must use Streamable HTTP at `/mcp`.

#### Remote access over Tailscale

Keep the server on loopback and let [`tailscale serve`](https://tailscale.com/kb/1312/serve) put HTTPS in front of it, reachable only from your tailnet:

```bash
PAPERLESS_URL=https://paperless.example.com \
  npx -y paperless-ngx-mcp --http --port 3000 --allowedHosts mcp-host.your-tailnet.ts.net
tailscale serve --bg 3000
```

Then point each client at `https://mcp-host.your-tailnet.ts.net/mcp` with its own token, for example Claude Code:

```bash
claude mcp add --transport http paperless https://mcp-host.your-tailnet.ts.net/mcp \
  --header "Authorization: Bearer $PAPERLESS_TOKEN"
```

or Codex (`~/.codex/config.toml`), which reads the token from an environment variable:

```toml
[mcp_servers.paperless]
url = "https://mcp-host.your-tailnet.ts.net/mcp"
bearer_token_env_var = "PAPERLESS_TOKEN"
```

or Cursor (`~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "paperless": {
      "url": "https://mcp-host.your-tailnet.ts.net/mcp",
      "headers": { "Authorization": "Bearer ${env:PAPERLESS_TOKEN}" }
    }
  }
}
```

`tailscale serve` passes the `*.ts.net` name on as the `Host` header, so `--allowedHosts` must list it: without it every request gets 403 `Invalid Host`. The first request after starting `tailscale serve` can take a few seconds while Tailscale fetches the HTTPS certificate.

## Error Handling

A missing `PAPERLESS_URL` (or, in stdio mode, `PAPERLESS_API_KEY`) stops the server at startup with a message saying what to set. In HTTP mode a missing or rejected client token gets `401` before any tool runs.

Tool calls return clear errors when:
- The API token is wrong (stdio mode)
- The Paperless-NGX server is unreachable
- The underlying API rejects the operation — Paperless's own message is passed through (e.g. `{"non_field_errors":["password not specified"]} (HTTP 400)`), while HTML error pages are reduced to the status line
- A Paperless call doesn't finish within 90 seconds (file downloads and previews get 120 seconds, and `download_documents_bulk` stops at 100 MiB); for a timed-out write the error warns that the change may already have been applied. Error text is scrubbed of API tokens before it reaches the client.
- Tool parameters fail validation

## Development

You only need this section if you're modifying the server itself. End users should follow the [Quick Start](#quick-start) instead — there's no need to clone or build.

```bash
git clone https://github.com/cubinet-code/paperless-ngx-mcp.git
cd paperless-ngx-mcp
npm install        # install dependencies
npm run start      # run the server with tsx (no build step)
npm run build      # compile TypeScript to build/
npm test           # unit tests (node:test + tsx)
npm run inspect    # build, then launch @modelcontextprotocol/inspector
```

`npm run start` accepts the same flags / env vars as the built binary.

### End-to-end tests

E2E tests spin up a real Paperless-NGX container via Docker Compose:

```bash
npm run test:e2e:up    # start the test stack (paperless + redis)
npm run test:e2e       # run the e2e suite against it
npm run test:e2e:down  # tear down and remove volumes
```

Runs against `ghcr.io/paperless-ngx/paperless-ngx:3.6.0`.

Built with:
- [MCP TypeScript SDK v2](https://github.com/modelcontextprotocol/typescript-sdk) (`@modelcontextprotocol/server`, `/node`, `/express`) — MCP server
- [zod](https://github.com/colinhacks/zod) — schema validation
- [axios](https://github.com/axios/axios) — HTTP client (with keep-alive agents, a 60s idle timeout and a 90s per-request deadline)

## API Documentation

This MCP server wraps endpoints from the Paperless-NGX REST API. See the [official API documentation](https://docs.paperless-ngx.com/api/) for details on the underlying behaviour and field semantics.

## License

ISC. See [LICENSE](LICENSE).
