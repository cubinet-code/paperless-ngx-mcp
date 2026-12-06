import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { MAX_FILE_BYTES, readFileInput } from "./fileInput";

describe("readFileInput", () => {
  let base: string;
  let root: string;
  let outside: string;

  before(async () => {
    base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fileinput-")));
    root = path.join(base, "root");
    await fs.mkdir(path.join(root, "sub"), { recursive: true });
    await fs.writeFile(path.join(root, "sub", "inside.pdf"), "inside");
    outside = path.join(base, "secret.txt");
    await fs.writeFile(outside, "secret");
    await fs.symlink(outside, path.join(root, "link-out.txt"));
    await fs.symlink(path.join(root, "sub", "inside.pdf"), path.join(root, "link-in.pdf"));
  });

  after(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  test("base64 that starts with '/' (JPEG) is content, not a path", async () => {
    const jpegHead = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const b64 = jpegHead.toString("base64");
    assert.ok(b64.startsWith("/9j/"));
    assert.deepEqual(await readFileInput(b64, { mode: "http" }), jpegHead);
    assert.deepEqual(await readFileInput(b64, { mode: "local" }), jpegHead);
  });

  test("a path is refused when no file root is configured, naming the setting", async () => {
    await assert.rejects(
      () => readFileInput(path.join(root, "sub", "inside.pdf"), { mode: "local" }),
      (err: Error) =>
        /PAPERLESS_FILE_ROOT/.test(err.message) && /--fileRoot/.test(err.message) && /File folder/.test(err.message)
    );
  });

  test("a file inside the root is read", async () => {
    const bytes = await readFileInput(path.join(root, "sub", "inside.pdf"), { mode: "local", fileRoot: root });
    assert.equal(bytes.toString(), "inside");
  });

  test("a symlink inside the root that stays inside is read", async () => {
    const bytes = await readFileInput(path.join(root, "link-in.pdf"), { mode: "local", fileRoot: root });
    assert.equal(bytes.toString(), "inside");
  });

  test("paths outside the root are refused, including ../ and symlinks", async () => {
    for (const p of [outside, path.join(root, "..", "secret.txt"), path.join(root, "link-out.txt"), "/etc/passwd"]) {
      await assert.rejects(
        () => readFileInput(p, { mode: "local", fileRoot: root }),
        /outside the allowed folder/,
        p
      );
    }
  });

  test("a sibling folder sharing the root's name prefix is outside", async () => {
    const sibling = `${root}-evil`;
    await fs.mkdir(sibling, { recursive: true });
    await fs.writeFile(path.join(sibling, "x.pdf"), "x");
    await assert.rejects(
      () => readFileInput(path.join(sibling, "x.pdf"), { mode: "local", fileRoot: root }),
      /outside the allowed folder/
    );
  });

  test("an outside path is refused the same way whether or not it exists", async () => {
    const messages: string[] = [];
    for (const p of [outside, path.join(base, "does-not-exist.txt")]) {
      await readFileInput(p, { mode: "local", fileRoot: root }).catch((e: Error) => messages.push(e.message.replace(p, "<p>")));
    }
    assert.equal(messages.length, 2);
    assert.equal(messages[0], messages[1]);
  });

  test("directories and FIFOs are refused", async () => {
    await assert.rejects(
      () => readFileInput(path.join(root, "sub"), { mode: "local", fileRoot: root }),
      /not a regular file/
    );
    const fifo = path.join(root, "pipe.pdf");
    execFileSync("mkfifo", [fifo]);
    await assert.rejects(
      () => readFileInput(fifo, { mode: "local", fileRoot: root }),
      /not a regular file/
    );
  });

  test("a file over the size cap is refused", async () => {
    const big = path.join(root, "big.pdf");
    const handle = await fs.open(big, "w");
    await handle.truncate(MAX_FILE_BYTES + 1);
    await handle.close();
    await assert.rejects(
      () => readFileInput(big, { mode: "local", fileRoot: root }),
      /larger than/
    );
  });

  test("HTTP mode refuses every path, even with a file root", async () => {
    await assert.rejects(
      () => readFileInput(path.join(root, "sub", "inside.pdf"), { mode: "http" }),
      /base64/
    );
  });

  test("a file with other hard links is refused", async () => {
    const hard = path.join(root, "hard.pdf");
    await fs.link(outside, hard);
    await assert.rejects(
      () => readFileInput(hard, { mode: "local", fileRoot: root }),
      /has other hard links; copy it into the folder instead/
    );
  });

  /** Makes realpath of `target` answer for real once, then `later` (a swap after the check). */
  const swapAfterFirstResolve = (t: { mock: { method: Function } }, target: string, later: string) => {
    const realpath = fs.realpath;
    let seen = 0;
    t.mock.method(fs, "realpath", (p: string, ...rest: unknown[]) =>
      p === target && seen++ > 0 ? Promise.resolve(later) : (realpath as Function)(p, ...rest)
    );
  };

  test("a file swapped after the check for another one inside the folder is refused", async (t) => {
    const inside = path.join(root, "sub", "inside.pdf");
    const other = path.join(root, "sub", "other.pdf");
    await fs.writeFile(other, "other");
    swapAfterFirstResolve(t, inside, other);
    await assert.rejects(() => readFileInput(inside, { mode: "local", fileRoot: root }), /changed while/);
  });

  test("a path that resolves outside the folder after the check is refused", async (t) => {
    const inside = path.join(root, "sub", "inside.pdf");
    swapAfterFirstResolve(t, inside, outside);
    await assert.rejects(() => readFileInput(inside, { mode: "local", fileRoot: root }), /outside the allowed folder/);
  });

  test("an absolute path made only of base64 characters is a path, not content", async () => {
    // 12 characters, all base64: before, this was decoded into garbage bytes.
    for (const p of ["/abc/def/ghi", "/Users/abcde"]) {
      await assert.rejects(() => readFileInput(p, { mode: "local" }), /PAPERLESS_FILE_ROOT/, p);
      await assert.rejects(() => readFileInput(p, { mode: "http" }), /not accepted over HTTP/, p);
    }
  });

  test("a drive-letter path is a path", async () => {
    await assert.rejects(() => readFileInput("C:\\Users\\x\\a.pdf", { mode: "http" }), /not accepted over HTTP/);
    await assert.rejects(() => readFileInput("D:/scans/a.pdf", { mode: "http" }), /not accepted over HTTP/);
  });

  test("garbage that is neither base64 nor an absolute path is refused", async () => {
    await assert.rejects(() => readFileInput("not base64!", { mode: "local", fileRoot: root }), /base64/);
  });
});
