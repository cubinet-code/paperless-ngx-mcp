import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { isLocalOrPrivateHost, isPrivateNetworkHost } from "./hostAddress";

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

describe("isPrivateNetworkHost (cleartext Paperless URLs without opting in)", () => {
  for (const host of [
    "localhost", "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.10", "169.254.1.1", "100.64.0.1", "100.101.102.103", "100.127.255.254", "[::1]", "[fd00::1]", "[fc00::5]",
    "[fe80::1]", "[febf::1]", "paperless", "paperless-ngx", "PAPERLESS", "nas.local", "paperless.lan", "paperless.internal",
    "paperless.home.arpa", "a.b.home.arpa", "Paperless.LAN",
  ]) {
    test(`${host} is a private-network host`, () => assert.equal(isPrivateNetworkHost(host), true));
  }

  for (const host of [
    "paperless.example.com", "8.8.8.8", "[2001:db8::1]", "[fec0::1]", "paperless.", "paperless.lan.", "local.example.com",
    "paperless.localhost.evil.example", "x.lan.evil.example", "home.arpa.evil", "-paperless", "paper_less", "",
    "paperless..lan", "172.32.0.1", "169.255.0.1", "0.0.0.123", "100.63.255.255", "100.128.0.1",
  ]) {
    test(`${JSON.stringify(host)} may be public`, () => assert.equal(isPrivateNetworkHost(host), false));
  }
});
