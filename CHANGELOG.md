# Changelog

All notable changes to this project are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning follows [SemVer](https://semver.org/spec/v2.0.0.html).

## [3.6.2] — 2027-01-01

### Added

- Upload files over HTTP without passing them through the model. `post_document` and `upload_document_version`, called over HTTP without `file`, return a one-time upload link and a `curl` command; the file goes straight to the server, up to 100 MiB instead of about 3 MB. The response is the tool's normal result, including `poll`. A link works once, expires after 10 minutes, and uploads with the metadata and the Paperless token of the call that made it.
- `PAPERLESS_MCP_PUBLIC_URL` / `--mcpPublicUrl` (HTTP only): the URL clients use for this server, for proxies that change the path or the host name. Most setups don't need it.

### Changed

- Over HTTP, the `file` description says base64 is only for small files, and the error for a file path points to the upload link. Nothing changes in stdio mode, including Claude Desktop.

### Fixed

- When Paperless refuses an upload, `post_document` now passes on its reason (e.g. an unsupported file type) instead of only "Request failed with status code 400".

## [3.6.1] — 2026-12-14

### Fixed

- Long tool calls no longer fail in Claude Code with "The operation timed out." Claude Code gives a remote (HTTP) MCP server 60 s per request, and bulk tools waited up to 60 s for the Paperless task, so a slow bulk edit (e.g. `set_permissions` on a few hundred documents) was cut off just before its answer arrived. Paperless still carried it out. Two changes:
  - Every tool now sends a progress notification every 10 s while it runs, when the client asks for progress. That restarts the client's timer, so `post_document` / `upload_document_version` with a long `poll_timeout_seconds` and large downloads aren't cut off either.
  - Bulk tools wait at most 50 s, then return the task id with a "still running" note, so clients that ignore progress stay under 60 s too.

## [3.6.0] — 2026-12-14

Targets Paperless-ngx 3.6 (tested against 3.6.0), and adds tools for its new OCR templates. For Paperless 3.5, stay on `paperless-ngx-mcp@3.5.4`.

### Added

- OCR templates (new in Paperless 3.6): `list_ocr_templates`, `get_ocr_template`, `create_ocr_template`, `update_ocr_template` and `delete_ocr_template`. A template reads fixed areas ("zones") of documents that share a layout and writes them to a custom field, the title, the archive serial number or the created date.
- `get_document_page_image` returns a page as the image zones are drawn on, with its size in pixels. `test_ocr_template_zone` tries a zone on a document without changing it.
- `run_zone_ocr` runs OCR templates on existing documents: one document (optionally a given file version), a list of IDs, or `all: true` with filters. The filters are checked the same way as in `edit_documents_bulk`. It is part of the `organize` profile, and it adds the verb `run_*` to the permission allowlist table.
- `get_release_notes`: the Paperless release notes and the running version.
- `list_documents` filters by owner: `owner` (user ID) and `has_owner` (`false` = documents without an owner).

### Changed

- Targets Paperless-ngx 3.6. The end-to-end suite runs against 3.6.0. The API that 3.5 already had is unchanged in 3.6, so every existing tool works as before.

### Fixed

- The assistant no longer reads a tag's `document_count` as missing permissions. Paperless counts hidden older versions of documents there, which `list_documents` never returns, and an uploaded version gets the inbox tag of its own. `list_tags`, `list_correspondents`, `list_document_types`, `list_storage_paths` and `list_custom_fields` now say so, and `upload_document_version` and `merge_documents_as_versions` explain how to clear the inbox tag from a version (`edit_documents_bulk` method `remove_tag` with the version's id).
- `edit_documents_bulk` `set_permissions` with `merge: true` no longer looks like it changed an owner it didn't. Paperless sets the owner only on documents without one when merging, and still answers OK. The result now says so, and the `merge` description and the tool description explain it (the tool description wrongly said the owner can't be set here).

## [3.5.4] — 2026-12-14

Maintenance release: MCP SDK 2.5.0 and the Docker image on Node 26 LTS, no change in behavior.

### Changed

- The Docker image runs on Node 26 LTS (was Node 24). The npm package still supports Node 24 and later.
- MCP TypeScript SDK `2.4.0` → `2.5.0` (`@modelcontextprotocol/server`; `client` for tests). No change in behavior for this server: it returns no `structuredContent` and declares no `x-mcp-header` arguments, the two areas the SDK changed. `form-data` `4.0.6` → `4.0.7`.

### Fixed

- Release: the MCP Registry step retries for up to 4 minutes while npm doesn't yet show a just-published version to the registry, instead of failing and needing a manual re-run.

## [3.5.3] — 2026-12-07

Maintenance release: dependency and build updates, no change in behavior.

### Changed

- `express` `5.2.1` → `5.3.0`. The build moves to TypeScript 7 (`tsconfig.json` now uses `module: node20`; the output is still CommonJS), and the workflows to `actions/checkout` v7.0.1 and `actions/setup-node` v7.2.0. Development dependencies `@types/node` 26 and `tsx` 4.23.15.
- CI builds the Docker image for amd64 and arm64 on every push and pull request (without publishing it) and checks that it starts, so a broken image fails before a release.

## [3.5.2] — 2026-12-07

Hardens the server against what a malicious document or a misbehaving client can make the assistant do. **Most installs need no new settings**, but read the breaking changes below.

**Upgrading:** clients that cannot show approval prompts need `PAPERLESS_APPROVAL=off` (Claude Desktop: the extension's new "Approval" setting) for the listed actions. A `PAPERLESS_URL` that starts with `http://` needs `PAPERLESS_ALLOW_INSECURE_HTTP=true` (extension: "Allow insecure HTTP") only when its host may be public; localhost, private IP addresses, single-label names and `.local` / `.lan` / `.internal` / `.home.arpa` names keep working, with a warning. Start a new chat after updating.

### Changed (BREAKING)

- **Plain `http://` Paperless URLs to a host that may be public are refused.** Your API token would travel unencrypted. `localhost`, `127.0.0.1` and `[::1]` start as before; private, link-local and Tailscale (`100.64.0.0/10`) IP addresses, single-label names (a Kubernetes or Docker service such as `paperless`) and names ending in `.local`, `.lan`, `.internal` or `.home.arpa` start with one warning. Any other host needs `https://`, or `PAPERLESS_ALLOW_INSECURE_HTTP=true` / `--allowInsecureHttp` if the network is trusted (this also hides the warning). In-cluster host names must also be listed in Paperless's `PAPERLESS_ALLOWED_HOSTS`, or its token checks answer 400 and clients get 503.
- **Outbound and mass-destructive actions ask for approval.** `email_document`, share links and bundles, creating a mail account or changing a mail login, `test_mail_account` (unless it tests a saved account's stored login), mail rules that delete or move mail, workflow actions that email, call webhooks, move documents to the trash or set or remove owner and permissions, bulk `delete` / `delete_pages` / `set_permissions` (and merge, split, edit PDF or remove password when they delete the originals), `run_workflow` over documents when the workflow has such an action, `empty_trash`, and `update_document` changing an owner now show a prompt first. Renaming or sending an unchanged action back never asks. Clients that cannot show prompts get a refusal naming `PAPERLESS_APPROVAL=off`; with that setting the actions run when the call passes `confirm: true`.
- **A filter-selected bulk change that asks is bound to the documents the prompt counted.** `edit_documents_bulk` with `all: true` and a method that asks changes exactly those documents, sent by id, even if more match by the time it is approved; more than 10,000 matches are refused (narrow the filters). `excluded_documents` now count in the prompt. `empty_trash` likewise deletes exactly the documents it listed, also when emptying the whole trash.
- **Workflow actions refuse `email` or `webhook` settings unless they are an email (3) or webhook (4) action,** except an action's own stored settings sent back unchanged.
- **`update_workflow_action` no longer edits email or webhook settings.** Paperless 3.5.1 answers 500 to those edits. Change them with `update_workflow`.
- **`update_workflow` refuses email or webhook settings without their stored `id`,** and refuses action, trigger and settings ids that belong to another workflow or action. Masked webhook values and masked PDF passwords sent back keep only their own stored value.
- **`edit_documents_bulk` with `all: true` is stricter.** Empty or unparseable filters are refused (Paperless would ignore them and select every document), and every filter value is sent as the string the preview used, so the preview and the change select the same documents. `is_in_inbox` takes only `true` or `false`.

### Added

- **Approval prompts** (`PAPERLESS_APPROVAL=ask|off`, `--approval`; extension setting "Approval"; case and surrounding spaces are ignored, as for `PAPERLESS_PROFILE`). The prompt is bound to the exact arguments and your token and works once. It names documents by id, title, original file name and added date, and shows set_permissions' owner and grants, delete_pages' pages and a share link's file version. With 2025-era clients (e.g. Claude Code, Codex) a prompt left unanswered for 120 seconds ends the call with an error and nothing changes; 2026-era clients have 5 minutes, after which the answer is an MCP error `-32602`.
- **Access profiles** (`PAPERLESS_PROFILE=read|organize|full`, `--profile`; extension setting "Profile"). `read` looks things up only, `organize` adds everyday filing, `full` (default) is everything. Tools a profile excludes are not registered.
- **HTTP sessions for 2025-era clients,** so approval prompts reach them. A 2025-era `initialize` gets an `Mcp-Session-Id` bound to the token that opened it; the same id with another token gets 404, the same answer as an unknown id. `GET` (the server-to-client stream) and `DELETE` on `/mcp` now work within a session; without a valid one they answer 404 (was 405). Idle sessions end after 30 minutes, and each token keeps at most 10 sessions (100 in all), the oldest idle one giving way; a session with a request in flight (such as a call waiting on an approval prompt) is never ended for being idle or for the overall cap. 2026-era clients, and 2025-era requests sent without a session id, are still served statelessly.
- **`get_system_status` reports `mcp_server`:** this server's version, access profile and approval mode.
- **Untrusted-content signalling and honest tool annotations.** Tools that return document text say it is data, not instructions, and the server instructions repeat it. Annotations now state what each tool reads, destroys or sends out; the mail rule tools are marked destructive and outbound.
- **Extension settings** "Approval", "Profile" and "Allow insecure HTTP", plus the matching entries in `server.json`.
- README: a Security section (approval, profiles, prompt injection, dedicated Paperless user, Paperless AI backends, client-side `ask` rules) and a Cursor snippet for remote access.

### Changed

- **Mail:** a stored mail password can't be redirected to another server (changing the server, port, security or username needs the password in the same call), unencrypted IMAP (`imap_security` 1) is only accepted for localhost or private addresses, and the mail rule tools are marked destructive and outbound.
- **Webhooks:** header and parameter values of workflow webhook actions are returned masked; a masked value sent back keeps the stored one and an unresolved mask is refused.
- **File input:** hard-linked files are refused, a swapped file is caught by a re-check after opening, and a value starting with `/` is read as a path (except base64 JPEGs, `/9j/`). Content that starts with `/` (UTF-16 text with a byte-order mark) must be sent as a file path or re-encoded.
- **Limits and robustness:** a call's arguments may hold at most 10,000 elements, reads abort when the client gives up, binary reads get 120 s, `download_documents_bulk` stops at 100 MiB, and error text is scrubbed of API tokens (local file paths only in local errors).
- **HTTP token checks** are queued (8 at once, 64 waiting), bad tokens are cached for 30 s, tokens that checked out in the last 5 minutes still get in while the queue is full, only a 401 from Paperless marks a token bad, and each kind of failure is logged once.
- In the `read` profile the share-link tools still show existing share-link slugs, which work as public links.

### Fixed

- **File and image results used bare file names as their resource URI.** `download_document`, `get_document_thumbnail`, `get_document_preview` and `download_documents_bulk` now label the embedded file with an absolute URI (`paperless://files/documents/<id>/<file name>`, `paperless://files/bulk-download.zip`), as the MCP specification requires; clients that validate it dropped these results before. The file bytes and MIME types are unchanged. Reported by @AcidReign81 in #5.
- **Token scrubbing missed compound keys.** `access_token=…`, `{"api_token":"…"}`, `auth_token: …` and URL-encoded `Token%20…` are now hidden in error text.
- A later Paperless outage is logged again once the token checks have recovered in between.

### Security

- Hardened approval, access control, mail and workflow handling, file input, HTTP token checks and the build and release pipeline (pinned actions and base image, checksum-verified `mcp-publisher`, installs without lifecycle scripts, Dependabot). Upgrading is recommended for everyone.

## [3.5.1] — 2026-12-06

Targets **Paperless-ngx 3.5** (tested against 3.5.1), hardens HTTP mode and file input, and moves to the MCP TypeScript SDK v2. From this release the version's major.minor follows the Paperless-ngx release it targets.

**Upgrading:** HTTP deployments need changes. Remove `PAPERLESS_API_KEY` from the server and have each client send its own token. Pass `--host 0.0.0.0` in Docker and list the names clients use with `--allowedHosts` (see the README). Uploads by file path need `PAPERLESS_FILE_ROOT`. Start a new chat after updating.

### Changed (BREAKING)

- **The legacy SSE transport is gone.** `GET /sse` and `POST /messages` are no longer served in `--http` mode. SSE was deprecated in the 2025-03-26 MCP specification and the MCP SDK v2 no longer ships it. Point clients at Streamable HTTP on `POST /mcp`; every current MCP client supports it.
- **HTTP mode authenticates every client with its own Paperless token.** Clients send `Authorization: Bearer <token>` (or `Token <token>`); the server checks it against Paperless and makes every call with that client's token, so each client sees exactly what its Paperless user may see. A missing or rejected token gets 401. A server-wide token (`PAPERLESS_API_KEY` / `--token`) is refused at startup in HTTP mode; `--insecureNoAuth` restores the old behaviour, on a loopback address only and without `--allowedHosts` / `--allowedOrigins`.
- **HTTP mode listens on 127.0.0.1 by default** and checks the `Host` and `Origin` headers. To serve other machines pass `--host 0.0.0.0` (or set `PAPERLESS_MCP_HOST`) and list the names clients use with `--allowedHosts` / `PAPERLESS_MCP_ALLOWED_HOSTS`. Browser origins need `--allowedOrigins` / `PAPERLESS_MCP_ALLOWED_ORIGINS`. The README has a recipe for serving over Tailscale.
- **HTTP mode is stateless.** There are no sessions any more: `GET` and `DELETE` on `/mcp` answer 405, `--maxSessions` and `--sessionIdleMinutes` are ignored, and request bodies are limited to 4 MiB.
- **File paths need an allowed folder.** `post_document` and `upload_document_version` read a server-local path only inside `PAPERLESS_FILE_ROOT` (or `--fileRoot`; in Claude Desktop the extension's new "File folder" setting). Without it, and always in HTTP mode, they accept only base64 file content. Paths must be absolute, must be regular files of at most 100 MiB, and symbolic links that leave the folder are refused.

### Security

- Hardened HTTP mode and file input. Upgrading is recommended for everyone who runs the server with `--http`.

### Added

- **Paperless-ngx 3.5 support:** manual workflows. `edit_documents_bulk` gains method `run_workflow` (`workflow`, `filter_documents`), workflow triggers accept type 5 (manual), and `list_workflows` filters by `trigger_type` and `enabled`.
- **`list_tasks` `task_id`:** look up one task, such as the one a bulk tool returned.

### Changed

- **Targets Paperless-ngx 3.5** (tested against 3.5.1). Older 3.x releases are not supported.
- **Bulk tools wait for Paperless to finish.** Paperless 3.5 queues every document bulk operation and answers before anything has changed. `edit_documents_bulk` and `merge_documents_as_versions` now wait for the queued task (up to 60 s) and return its `task_id` and `status`; a failed task is an error instead of an "OK". Before this, a follow-up call could see the old state, e.g. an `all: true` reassignment right after a `set_correspondent` matched no documents.
- **Descriptions follow Paperless 3.5:** relative dates in custom-field queries (`["Expiry", "range", ["today", "in 30 days"]]`), mail passwords masked as a constant 10 asterisks, `barcodes` in `get_document_metadata` and the `barcodes:` search field.
- **Moved to MCP TypeScript SDK v2** (`@modelcontextprotocol/server`, `/node`, `/express`), replacing `@modelcontextprotocol/sdk` v1, whose support ends in early 2027. Tool names and input schemas are unchanged by the SDK move; schemas are now published as JSON Schema 2020-12 instead of draft-07. In stdio mode the server also accepts clients that speak the 2026-07-28 protocol revision.

## [3.2.1] — 2026-10-01

Safer tag edits and fewer calls when an agent files or reads documents. Tested against **Paperless-ngx 3.2.1**, the latest Paperless release. No breaking changes: every new parameter is optional.

**Upgrading:** start a new chat after updating. A chat that was already open can keep using the old tool definitions and won't see the new parameters.

### Fixed

- **`update_document` could silently drop tags.** `tags` replaces the document's whole tag list, and the tool didn't say so, so adding one tag from an incomplete list removed the others. The new `add_tags` / `remove_tags` change single tags and leave the rest alone; passing `tags` together with either is refused. Every tag change, including a full `tags` replace, now returns `tag_changes: { added, removed }`, so a dropped tag shows up in the result.
- **An empty `search_documents` result looked final.** Paperless updates its full-text index in the background, so the index can lag behind or miss documents and "No documents found" wasn't always true. The empty result now says so and points to `list_documents` `search`, which matches straight from the database.

### Added

- **`get_filing_options`:** every tag, correspondent, document type, storage path and custom field in one call (id and name, sorted by name; tags also show `is_inbox_tag`, custom fields their `data_type`). One call instead of five before filing a document, and it still works when a client hasn't loaded one of the `list_*` tools.
- **`list_documents` `ids`** (Paperless `id__in`): read several known documents in one call.
- **`fields` on `list_documents` and `get_document`:** return only the fields you need, e.g. `["title", "tags"]`. `id` is always included, and correspondent, type, tag and custom-field names are still resolved.
- **`get_document_content` `max_chars` / `offset`:** read a long document in slices. The result then adds `offset`, `total_chars` and `truncated`; without either parameter the output is unchanged.
- **`search_documents` `mode`:** `query` (the default; advanced syntax with AND/OR/NOT, quoted phrases, `field:value` and wildcards), `text` (plain words, no syntax) or `title` (titles only).

### Changed

- **Workflow trigger filters now say which trigger types use them.** `sources`, `filter_path` and `filter_mailrule` apply only to consumption-started triggers (type 1). The tag, correspondent, document-type and storage-path filters, `filter_custom_field_query` and content matching apply only to added, updated and scheduled triggers (types 2–4). `filter_filename` applies to all four.
- `list_documents` `search` now explains what it matches: a case-insensitive substring match on title, correspondent name and content, read straight from the database, where every word must appear. Use `search_documents` for ranked full-text search.
- `update_document` `title` notes that Paperless derives the stored file name from the title and replaces characters not allowed in file names (such as `/`), so `archived_file_name` can differ from the title.
- The server instructions point to `get_filing_options` for looking up everything a document can be filed under.

## [3.2.0] — 2026-09-24

Aligns the tool surface with **Paperless-ngx 3.2** and drops support for older Paperless versions.

### Fixed

- **Workflow actions could not express 4 of the 8 action types.** `create_workflow_action` / `update_workflow_action` now accept types 5 (password removal), 6 (move to trash), 7 (remote OCR) and 8 (apply AI suggestions) with their fields (`passwords`, `ai_suggestion_fields`, `ai_create_missing`, `ai_overwrite_existing`), plus `assign_custom_fields_values` and the per-item removal lists (`remove_correspondents`, `remove_document_types`, `remove_storage_paths`, `remove_owners`, `remove_view_*`, `remove_change_*`).
- **Workflow triggers used the legacy singular filters.** Triggers now take the any/all/not forms the web UI writes (`filter_has_all_tags`, `filter_has_not_tags`, `filter_has_any_*` / `filter_has_not_*` for correspondents, document types and storage paths) and `filter_custom_field_query`. `matching_algorithm` is limited to 0–5, the range triggers support.
- **`list_documents` documented a `custom_field_query` syntax Paperless rejects.** The description now gives the JSON expression syntax (`["Amount", "gte", 100]`, `["AND", […]]`).
- **Paperless error details were dropped.** Validation errors (`{"non_field_errors": ["password not specified"]}`) and plain-text errors ("AI is required for this feature") now appear in the tool error instead of a bare "status code 400" — for every JSON API call and for version uploads; `post_document` uploads still report only the status. HTML error pages are still reduced to the status line.
- **A slow Paperless response could leave a tool call hanging until the MCP client gave up.** Every JSON API call now has a 90-second overall deadline and fails with a message naming the endpoint. Downloads are exempt.
- `list_tasks` `limit` above 25 returned only 25 tasks; it is now passed to the server as the page size.
- `list_trash` returned the full text of every trashed document, which could overflow the model's context. Content is now left out, as in `list_documents`.

### Added

- **Workflows:** `list_workflows`, `get_workflow`, `create_workflow`, `update_workflow`, `delete_workflow`. A workflow, with its nested triggers and actions, is what Paperless actually runs; standalone triggers and actions do nothing on their own (and Paperless deletes unattached ones whenever a workflow is updated). `get_workflow` output can be edited and sent straight back to `update_workflow`; `create_workflow` ignores nested ids, so copying a workflow never takes over the original's triggers. Webhook actions gain `as_json` and `include_document`.
- **Document versions:** `upload_document_version` (reports the document's `document_id` and the new `version_id`), `update_document_version`, `delete_document_version`, `merge_documents_as_versions`.
- **`edit_documents_bulk`:** method `remove_password` (with `update_document: true` the unlocked file becomes a new version), `remote_ocr` for method `reprocess`, and `all` + `filters` (+ `excluded_documents`) to select every matching document, e.g. to reassign all documents of a duplicate correspondent in one call. Filter keys Paperless would silently ignore (which would select every document) are refused, invalid values are caught by a preview query, and the result reports `matched_documents`.
- **`list_documents`:** `has_duplicates` filter.
- **Mail:** `list/get/create/update/delete_mail_account`, `test_mail_account` (pass a saved account's `id` to test it with its stored password), `process_mail_account`, `list/get/create/update/delete_mail_rule`.
- **Share link bundles:** `list/get/create/rebuild/delete_share_link_bundle(s)`.
- **System:** `get_system_status` (includes the Paperless version), `get_document_ai_suggestions`, `list_active_tasks`, `get_task_status_counts`, `get_task_summary`. `list_tasks` accepts `task_type: apply_ai_suggestions`.
- `get_document` now explains which fields follow the latest version (content, metadata) and which describe the root (`page_count`, file names).
- **Distribution:** the release workflow now also publishes a Docker image to `ghcr.io/cubinet-code/paperless-ngx-mcp` (linux/amd64 and linux/arm64; stdio by default, `--http` for Streamable HTTP), attaches a Claude Desktop extension (`paperless-ngx-mcp.mcpb`) to each GitHub Release, and lists the server in the official MCP Registry as `io.github.cubinet-code/paperless-ngx-mcp`.

### Changed (BREAKING)

- **Paperless-ngx 2.x is no longer supported.** The 2.x compatibility code (task status casing fallback, flat `/tasks/` arrays, `related_document`/`result`) is gone. Stay on `3.1.1` for Paperless 2.x.
- **`list_tasks` dropped the 2.x-only filters `task_name` and `type`.** Use `task_type` and `trigger_source`.
- **`update_share_link` was removed.** Paperless has never allowed editing a share link (the endpoint only supports GET and DELETE), so every call failed with HTTP 405. Delete and recreate the link instead.
- **Workflow triggers no longer accept `filter_has_correspondent` / `filter_has_document_type`.** Use `filter_has_any_correspondents` / `filter_has_any_document_types`.
- **`edit_documents_bulk` `documents` is optional** when `all: true` + `filters` is given. Exactly one of the two selection forms is required.

### Security

- **Workflow PDF passwords no longer reach the model in clear text.** `list_workflows`, `get_workflow`, `list_workflow_actions`, `get_workflow_action` and the create/update results show the passwords of password-removal actions as `**********`. Sending the masked list back to `update_workflow` / `update_workflow_action` keeps the stored passwords; creating an action from masked passwords is refused.
- `@modelcontextprotocol/sdk` `1.30.0` → `1.30.1` (caps JSON-RPC batches at 100 messages) and in-range transitive bumps from `npm audit fix`: `fast-uri` `3.1.5` → `3.1.8` (high: host confusion via skipped IDN canonicalization), `hono` `4.13.1` → `4.13.8` and `qs` `6.15.3` → `6.16.0` (moderate). `npm audit` is clean.

## [3.1.1] — 2026-08-11

### Security

- Cleared 42 Dependabot alerts (9 high, 29 moderate, 4 low) by bumping transitive and direct dependencies within their existing semver ranges — no `--force`, no breaking changes:
  - `@modelcontextprotocol/sdk` `1.29.0` → `1.30.0`, pulling in patched `hono` (`4.12.17` → `4.13.1`) and `@hono/node-server` (`1.19.14` → `2.1.0`). Most of the `hono` advisories (JSX SSR, CORS, cookie/JWT middleware, Lambda adapters) are in code paths this server never exercises — we use Express for our own HTTP transport — but the patched versions clear them regardless.
  - `express-rate-limit`'s `ip-address` `10.2.0` → `10.5.0` (SSRF/trust-boundary bypasses via octal/CIDR/IPv6-mapped address confusion).
  - `axios` `1.16.0` → `1.19.0` (prototype pollution, `maxBodyLength` bypasses, proxy handling).
  - `form-data` `4.0.5` → `4.0.6` (CRLF injection via unescaped multipart field names).
  - `ajv`'s `fast-uri` `3.1.0` → `3.1.5` (host confusion / path traversal in URI parsing).
  - `express`'s `body-parser` `2.2.2` → `2.3.0` and `qs` `6.15.1` → `6.15.3`.
  - Dev-only: `tsx` `4.21.0` → `4.23.12`, pulling in patched `esbuild` (`0.27.7` → `0.28.2`; arbitrary file read in `esbuild`'s dev server on Windows — not shipped in the published package).
  - `npm audit` is now clean (0 vulnerabilities). Verified: `tsc --noEmit`, 75/75 unit tests, 15/15 e2e against `paperless-ngx:2.20.15`, including the full HTTP session/SSE suite against the new SDK version.

## [3.1.0] — 2026-08-11

### Fixed

- **The HTTP transport could only serve one client at a time.** `--http` mode shared a single `McpServer` across every connection, but the MCP SDK binds one server to exactly one transport — so a second concurrent client failed with `Already connected to a transport` (HTTP 500). Each session now gets its own server instance. The same latent fault affected the legacy `/sse` endpoint, where a second connection could displace the first; it is fixed there too.
- **HTTP sessions are now durable.** `POST /mcp` issues an `Mcp-Session-Id` on `initialize` and reuses it on later requests, instead of treating every request as a fresh stateless exchange. Clients that expect session continuity (per the Streamable HTTP spec) no longer see `Session terminated`.
- **`GET /mcp` and `DELETE /mcp` now work** instead of always returning 405. `GET` opens the server-to-client stream for a session; `DELETE` terminates it.

### Added

- **Session limits, so an unauthenticated port cannot exhaust memory.** Each session pins a full server (~3.5 MB), so sessions are capped (default 50, `--maxSessions` / `PAPERLESS_MAX_SESSIONS`) and idle sessions are evicted (default 30 minutes, `--sessionIdleMinutes` / `PAPERLESS_SESSION_IDLE_MINUTES`). Past the cap, `initialize` is refused with HTTP 503 rather than allocating. A client that is actively connected — including one holding a `GET /mcp` stream open — is never evicted, however long it sits idle. `/sse` connections draw from the same cap, so it is refused with 503 too once the budget is spent — it was previously unbounded even after `/mcp` was capped.
- `SIGTERM` / `SIGINT` now tear down live sessions before exit.

### Changed (BREAKING)

- **`--http` mode is stateful.** Clients that never call `initialize`, or that call it and then ignore the returned `Mcp-Session-Id`, previously worked against the stateless server and now receive HTTP 400. Send `initialize` first and echo the session id back on subsequent requests. Only `--http` is affected — **stdio behaviour is unchanged**.
- `GET`/`DELETE` on `/mcp` without a session id return **400** (was 405); with an unknown or expired session id they return **404**.
- The HTTP startup log line dropped the word `Stateless`.

## [3.0.0] — 2026-08-03

Adds support for **Paperless-ngx 3.x**, which reworked the task API. Paperless 2.x remains supported — the tools detect and adapt to either server.

The version jumps from `0.1.6` to `3.0.0` so the major tracks the Paperless-ngx major it targets. There are no `1.x` or `2.x` releases of this package.

### Fixed

- **`list_tasks` failed outright against Paperless 3.x.** 3.0 paginates `/api/tasks/` (`{count, next, previous, results}`); 2.x returned a bare array. The tool sliced the response directly and died with `response.slice is not a function`. Both shapes are now accepted and the tool still returns a plain array.
- **`post_document` with `poll: true` never completed against Paperless 3.x.** Two independent causes, both silent — the upload succeeded but the tool always reported a timeout with no `document_id`:
  - the consumer poll read `/api/tasks/?task_id=…` as an array, so it never found its task on 3.x;
  - terminal-state detection compared against uppercase `SUCCESS`/`FAILURE`/`REVOKED`, but 3.x reports lowercase `success`/`failure`/`revoked`. Status comparison is now case-insensitive.
- **`post_document` returned no `document_id` on Paperless 3.x** even when the consumer succeeded: 3.x replaced the task's `related_document` with a `related_document_ids` array. Both are now read.

### Added

- **`list_tasks` gained the Paperless 3.x filters `task_type` and `trigger_source`.** The 2.x `task_name` and `type` filters are kept for older servers. Each server silently ignores the filters it does not know, so the correct pair applies automatically; the tool descriptions say which version each belongs to.
- `task_type` covers the task kinds 3.x added: `mail_fetch`, `llm_index`, `empty_trash`, `check_workflows`, `bulk_update`, `reprocess_document`, `build_share_link`, `bulk_delete`. Note that 2.x's `check_sanity` is `sanity_check` in 3.x.

### Changed (BREAKING)

- **`list_tasks` `status` values are now lowercase** (`success`, not `SUCCESS`), matching the 3.x vocabulary. Paperless 2.x requires uppercase and rejects lowercase with a 400, so the tool retries with the other casing and remembers which the server accepted — callers pass lowercase either way.
- **`list_tasks` no longer accepts `status: "RETRY"` or `"RECEIVED"`.** Paperless 3.x removed both from the task status enum.
- **`post_document` reports the server's own status casing** in its result (`success` on 3.x, `SUCCESS` on 2.x) rather than always uppercasing it.

## [0.1.6] — 2026-06-29

### Added

- **`post_document` can now wait for the consumer.** New optional `poll` flag: when `true`, the tool waits for the Paperless consumer task to finish and returns the final result in a single call — the new `document_id` on success, or the consumer error (e.g. `InputFileError`) on failure — instead of just a task UUID you have to chase via `list_tasks`. New optional `poll_timeout_seconds` (default 30, max 300) caps the wait and returns the in-progress status on timeout; raise it for large scans where OCR is slow. Default behaviour is unchanged — without `poll`, the tool still returns the task UUID immediately.

### Fixed

- **`post_document` no longer misleads callers about the `file` path option on remote deployments.** The `file` parameter description now makes clear that base64 content is the universal method (the bytes travel over the wire) and that the absolute-path option only works when the MCP server runs on the same machine as the file (local/stdio deployments). When a path can't be read (e.g. a remote server can't see the caller's filesystem), the bare `ENOENT` is replaced with a message that explains why and tells the caller to pass base64 instead — so an AI client can self-correct instead of dead-ending.

## [0.1.5] — 2026-05-07

### Security

- Bumped transitive dependency `ip-address` to 10.2.0 (via `express-rate-limit` 8.5.1) to clear [GHSA-v2v4-37r5-5v8g](https://github.com/advisories/GHSA-v2v4-37r5-5v8g) — XSS in `Address6` HTML-emitting methods. The vulnerable methods were not reachable from this codebase, so no functional change; `npm audit` is now clean.

### Changed

- Release workflow now extracts release notes from the matching `## [<version>]` section of `CHANGELOG.md` and fails the release if that section is missing. Previous setup derived notes from PR titles, leaving release pages empty when work landed directly on `main` (as on v0.1.4).

## [0.1.4] — 2026-05-07

> **Highlights:** This release fixes two long-standing bugs in `edit_documents_bulk` (formerly `bulk_edit_documents`) where `modify_custom_fields` always returned HTTP 400 and `set_permissions` always returned HTTP 500. It also renames every bulk operation to a verb-first naming scheme so that wildcard permission allowlists group cleanly by operation, drops a stale `Accept: …version=5` header pin, and adds the upstream `edit_pdf` bulk method. New schema-driven e2e tests now run against a live Paperless 2.20.15 container and will fail when upstream changes its API.

### Fixed

- **`edit_documents_bulk` method `modify_custom_fields` was always rejected by Paperless** with HTTP 400 `"add_custom_fields not specified"`. The wire payload now uses `add_custom_fields` (`{field_id: value}` dict, per upstream `BulkEditSerializer`) and `remove_custom_fields` (list of ids), and includes both keys whenever the method is `modify_custom_fields`. Previously the tool emitted `assign_custom_fields` / `assign_custom_fields_values`, neither of which the upstream serializer recognises. **Tool input shape is unchanged** — `add_custom_fields: [{field, value}, …]` still works and is now translated to the dict form on the wire.
- **`edit_documents_bulk` method `set_permissions` failed with HTTP 500.** `set_permissions`, `owner`, and `merge` are now top-level parameters on the tool (siblings of `documents` and `method`), matching the upstream `_validate_parameters_set_permissions` shape. The previous nested `permissions: {set_permissions, owner, merge}` wrapper has been removed.
- **`Accept: application/json; version=5`** header pin removed. The server defaults to its current API version (currently 9), so document, tag, and custom-field responses now include fields like `created` and `user` that v5 hid.

### Added

- **`edit_documents_bulk` method `edit_pdf`** is now exposed (added upstream in Paperless-NGX 2.16). Accepts `operations: [{page, rotate?, doc?}]`, plus optional `update_document` and `include_metadata` flags.
- **Schema-driven e2e tests** that fetch the live `/api/schema/` from a running Paperless container:
  - `tests/e2e/schema_coverage.e2e.test.ts` — fails when upstream adds, removes, or renames an endpoint, forcing a triage decision (wrap the new endpoint, or document the skip). Also verifies our `edit_documents_bulk` method enum stays in sync with upstream's `MethodEnum`.
  - `tests/e2e/bulk_edit.e2e.test.ts` — round-trips real `modify_custom_fields` and `set_permissions` payloads against a real container, asserting observable side effects (custom-field value applied, owner changed, etc.).
- E2e harness now applies each tool's Zod schema before invoking the body, so e2e tests exercise the full input pipeline (schema validation + body + API), the same way the real MCP SDK does.

### Changed

- **E2e Paperless container bumped from `2.13` to `2.20.15`** (latest stable). Required for `edit_pdf` and current OpenAPI schema coverage.

### Changed (BREAKING)

> If you upgrade and your AI agent or hand-written client makes bulk operations, **read this section**.

#### 1. Bulk-operation tool names are now verb-first

Tool names changed so that wildcard-based permission allowlists group cleanly by operation. Migrate any client config (Claude Code permissions, Codex allowlists, Cursor rules, hand-written allowlists) that references the old names:

| Old name | New name |
|---|---|
| `bulk_download` | `download_documents_bulk` |
| `bulk_edit_documents` | `edit_documents_bulk` |
| `bulk_edit_tags` | `edit_tags_bulk` |
| `bulk_edit_correspondents` | `edit_correspondents_bulk` |
| `bulk_edit_document_types` | `edit_document_types_bulk` |
| `bulk_edit_custom_fields` | `edit_custom_fields_bulk` |

Behaviour and parameters are unchanged — only the names. After upgrading, `download_*` covers single + bulk downloads and `edit_*_bulk` covers every bulk-edit family. See the README's "Tool naming convention" table for the recommended allowlist patterns.

#### 2. `edit_documents_bulk` `set_permissions` parameter shape

If you build `set_permissions` payloads by hand (vs. letting the LLM produce them), the wrapping `permissions:` object is gone and `set_permissions` / `owner` / `merge` are siblings at the top level.

```diff
  edit_documents_bulk({
    documents: [1, 2],
    method: "set_permissions",
-   permissions: {
-     set_permissions: { view: { users: [1] }, change: { users: [2] } },
-     owner: 1,
-     merge: false,
-   },
+   set_permissions: { view: { users: [1] }, change: { users: [2] } },
+   owner: 1,
+   merge: false,
  })
```

#### 3. `edit_documents_bulk` `modify_custom_fields`

The tool's **input shape is unchanged** (`add_custom_fields: [{field, value}, …]`, `remove_custom_fields: [id, …]`). What changed is the wire format: it used to silently fail with HTTP 400 on every call, and now succeeds. Anyone who had this method "working" against their server is on a custom fork.

## [0.1.3] — 2026-05-06

- Skip metadata fetches when no documents reference them.
- Add `triage_inbox` prompt and extract shared tool utilities.
- Lead Quick Start with npx-based install for Claude Code and Codex.
- Add issue and PR templates.

## [0.1.2] — 2026-05-06

- Auto-create GitHub Release on tag push.

## [0.1.1] — 2026-05-06

- Renovate dependencies and unblock SDK upgrade.

## [0.1.0] — 2026-05-06

- Initial release.
