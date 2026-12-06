import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { isLocalOrPrivateHost } from "./hostAddress";

describe("isLocalOrPrivateHost", () => {
  for (const host of [
    "localhost", "LOCALHOST", "127.0.0.1", "127.255.255.254", "10.0.0.5", "172.16.0.1", "172.31.255.255",
    "192.168.1.10", "::1", "[::1]", "fc00::1", "fd12:3456::7", "::ffff:127.0.0.1", "::ffff:192.168.1.1", "::ffff:a00:1",
    "0:0:0:0:0:0:0:1",
  ]) {
    test(`${host} is allowed`, () => assert.equal(isLocalOrPrivateHost(host), true));
  }

  for (const host of [
    "localhost.", "10.0.0.1.", "::1.", "imap.example.com", "mail.localhost.evil.example", "8.8.8.8", "172.15.0.1", "172.32.0.1", "192.169.0.1", "11.0.0.1", "169.254.1.1",
    "::ffff:8.8.8.8", "::ffff:808:808", "::127.0.0.1", "fe80::1", "2001:db8::1", "fbff::1", "::2", "::",
    "10.0.0", "10.0.0.256", "010.0.0.1", "127.1", "0x7f.0.0.1", "2130706433", "10.0.0.1.evil.example", "", " 10.0.0.1",
  ]) {
    test(`${JSON.stringify(host)} is refused`, () => assert.equal(isLocalOrPrivateHost(host), false));
  }
});
