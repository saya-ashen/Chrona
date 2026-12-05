import { expect, test } from "bun:test";
import { hasLoopbackPeer, isLoopbackPeer } from "./request-peer";

test.each([
  ["127.0.0.0", true], ["127.255.255.255", true], ["126.255.255.255", false], ["128.0.0.0", false],
  ["::1", true], ["0:0:0:0:0:0:0:1", true], ["::", false], ["::2", false],
  ["::FFFF:127.0.0.1", true], ["::ffff:7fff:ffff", true], ["0:0:0:0:0:ffff:7f00:1", true],
  ["::ffff:128.0.0.0", false], ["::ffff:8000:0", false],
  ["localhost", false], ["127.0.0.256", false], ["", false], [undefined, false],
] as const)("classifies peer address %s as loopback=%s", (address, loopback) => {
  expect(isLoopbackPeer(address)).toBe(loopback);
});

test("takes peer identity from the server socket binding", () => {
  const request = new Request("http://localhost/api/relay", { headers: { "x-forwarded-for": "127.0.0.1" } });
  expect(hasLoopbackPeer(undefined, request)).toBe(false);
  expect(hasLoopbackPeer({ server: {} }, request)).toBe(false);
  expect(hasLoopbackPeer({ server: { requestIP: () => null } }, request)).toBe(false);
  expect(hasLoopbackPeer({ server: { requestIP: () => ({ address: "192.0.2.1" }) } }, request)).toBe(false);
  expect(hasLoopbackPeer({ server: { requestIP: peer => peer === request ? { address: "::1" } : null } }, request)).toBe(true);
});
