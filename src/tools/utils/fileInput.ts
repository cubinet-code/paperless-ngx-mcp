import type { CallToolResult, ServerContext } from "@modelcontextprotocol/server";
import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

const BASE64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;

/** Largest file a tool reads from disk or takes through an upload link. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

/**
 * Where a tool's `file` argument may come from.
 * - `http`: the client is remote, so only base64 content is accepted: a remote
 *   client must never name files on the server. With `createUploadLink`, a
 *   call without a file gets a one-time link to send the file to instead.
 * - `local` (stdio): base64, or an absolute path inside `fileRoot`. Without a
 *   `fileRoot`, paths are refused.
 */
export type FileInputPolicy =
  | { mode: "http"; createUploadLink?: (ctx: ServerContext, send: SendFile) => CallToolResult }
  | { mode: "local"; fileRoot?: string };

/** Uploads a file to Paperless and returns the tool's answer as JSON text. */
export type SendFile = (file: Buffer) => Promise<string>;

/** A refusal or read failure of a tool's file argument; its text may name local paths. */
export class FileInputError extends Error {}

/** The safest policy, used when a caller doesn't say otherwise. */
export const DEFAULT_FILE_INPUT_POLICY: FileInputPolicy = { mode: "local" };

/** The folder paths may be read from under `policy`, if any. */
export const fileRootOf = (policy: FileInputPolicy): string | undefined =>
  policy.mode === "local" ? policy.fileRoot : undefined;

const FILE_ROOT_SETTING =
  "PAPERLESS_FILE_ROOT (or --fileRoot; in Claude Desktop the extension's \"File folder\" setting)";

function isLikelyBase64(value: string): boolean {
  return value.length > 0 && value.length % 4 === 0 && BASE64_REGEX.test(value);
}

/**
 * A string that starts like an absolute path ("/", or a drive letter such as
 * "C:\") is a path, even if it is also valid base64; "/9j/" is the one
 * exception, since every base64 JPEG starts with it.
 */
function looksLikePath(value: string): boolean {
  return (value.startsWith("/") && !value.startsWith("/9j/")) || /^[A-Za-z]:[\\/]/.test(value);
}

export const FILE_INPUT_DESCRIPTION =
  "The file as base64-encoded content (works everywhere). Alternatively, only when this server runs locally over stdio and its operator has set " +
  FILE_ROOT_SETTING +
  ": an absolute path to a file inside that folder, which the server reads from its own disk. Paths are refused over HTTP and when no folder is set.";

const UPLOAD_LINK_DESCRIPTION =
  "Leave this out to upload a file from the user's machine: the tool then returns a one-time link and a curl command that sends the file there directly. Use that whenever you can run commands where the file is. Only for small files (up to about 50 KB), or when you can't run commands: the file as base64-encoded content. File paths are refused.";

/** The `file` parameter of an upload tool: optional where a link can stand in for it. */
export const fileInputField = (policy: FileInputPolicy) =>
  policy.mode === "http" && policy.createUploadLink
    ? z.string().optional().describe(UPLOAD_LINK_DESCRIPTION)
    : z.string().describe(FILE_INPUT_DESCRIPTION);

/** Runs an upload tool: sends its file, or answers with a link when there is none. */
export async function uploadFile(
  file: string | undefined,
  policy: FileInputPolicy,
  ctx: ServerContext,
  send: SendFile
): Promise<CallToolResult> {
  if (!file && policy.mode === "http" && policy.createUploadLink) return policy.createUploadLink(ctx, send);
  return { content: [{ type: "text", text: await send(await readFileInput(file ?? "", policy)) }] };
}

/** true when `target` lies strictly inside `root` (compared by path segment). */
export function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Resolves a tool's `file` argument (base64 content or an allowed path) to bytes. */
export async function readFileInput(
  file: string,
  policy: FileInputPolicy = DEFAULT_FILE_INPUT_POLICY
): Promise<Buffer> {
  if (!looksLikePath(file) && isLikelyBase64(file)) return Buffer.from(file, "base64");
  if (!looksLikePath(file) && !path.isAbsolute(file)) {
    throw new FileInputError("Invalid input: provide the file as base64-encoded content.");
  }
  if (policy.mode === "http") {
    throw new FileInputError(
      "File paths are not accepted over HTTP: a remote client can't name files on the server. " +
        (policy.createUploadLink
          ? "Call this tool again without `file` to get a one-time link to send the file to."
          : "Send the file as base64-encoded content.")
    );
  }
  if (!policy.fileRoot) {
    throw new FileInputError(
      `Reading files from disk is turned off. Send the file as base64-encoded content, or have the operator set ${FILE_ROOT_SETTING} to a folder the server may read from.`
    );
  }
  return readConfinedFile(file, policy.fileRoot);
}

async function readConfinedFile(file: string, fileRoot: string): Promise<Buffer> {
  const outside = () =>
    new FileInputError(
      `'${file}' is outside the allowed folder set by ${FILE_ROOT_SETTING}. Move the file there or send it as base64-encoded content.`
    );
  // Lexical check first, so a path outside the folder is refused without
  // touching the disk (no hint whether it exists).
  if (!isInside(path.resolve(fileRoot), path.resolve(file))) throw outside();

  let realRoot: string;
  let realFile: string;
  try {
    realRoot = await fs.realpath(fileRoot);
    realFile = await fs.realpath(file);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new FileInputError(`Could not read '${file}' (${reason}).`);
  }
  // Symlinks are resolved, so a link inside the folder can't point out of it.
  if (!isInside(realRoot, realFile)) throw outside();

  // Open once with O_NOFOLLOW (the final component can't be swapped for a
  // link after the check) and O_NONBLOCK (a FIFO can't hang the open), then
  // check and read through the same handle. Both flags are undefined (0) on
  // Windows; the re-check below narrows the race there too.
  const couldNotRead = (err: unknown) => {
    const reason = err instanceof Error ? err.message : String(err);
    return new FileInputError(`Could not read '${file}' (${reason}).`);
  };
  const handle = await fs
    .open(realFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    .catch((err: unknown) => {
      throw couldNotRead(err);
    });
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw new FileInputError(`'${file}' is not a regular file.`);
    // A hard link in the folder can name a file that lives anywhere.
    if (stat.nlink > 1n) throw new FileInputError(`'${file}' has other hard links; copy it into the folder instead.`);
    // A directory on the way could have been swapped for a link between the
    // check and the open. Resolve again: the path must still lead inside the
    // folder, to the very file that was opened. This narrows the race rather
    // than closing it (Node has no openat to open relative to a checked folder).
    let again: string;
    let current: BigIntStats;
    try {
      again = await fs.realpath(realFile);
      current = await fs.stat(again, { bigint: true });
    } catch (err) {
      throw couldNotRead(err);
    }
    if (!isInside(realRoot, again)) throw outside();
    if (current.dev !== stat.dev || current.ino !== stat.ino) {
      throw new FileInputError(`'${file}' changed while it was being opened. Try again.`);
    }
    if (stat.size > BigInt(MAX_FILE_BYTES)) {
      throw new FileInputError(
        `'${file}' is larger than ${MAX_FILE_BYTES / (1024 * 1024)} MiB, the most this server reads from disk.`
      );
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}
