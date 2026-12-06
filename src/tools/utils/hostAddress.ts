import { isIPv6 } from "node:net";

/** A canonical dotted-quad: four decimal octets without leading zeros (so no octal reading is possible). */
function parseIPv4(text: string): number[] | undefined {
  const parts = text.split(".");
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const value = Number(part);
    if (value > 255) return undefined;
    octets.push(value);
  }
  return octets;
}

const isPrivateIPv4 = ([a, b]: number[]) =>
  a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);

/** The eight 16-bit groups of an IPv6 literal, or undefined when it isn't one. */
function parseIPv6(text: string): number[] | undefined {
  if (!isIPv6(text) || text.includes("%")) return undefined;
  let rest = text;
  const tail = rest.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const quad = parseIPv4(tail[1]);
    if (!quad) return undefined;
    rest = rest.slice(0, -tail[1].length) + ((quad[0] << 8) | quad[1]).toString(16) + ":" + ((quad[2] << 8) | quad[3]).toString(16);
  }
  const [head, back] = rest.split("::");
  const front = head ? head.split(":") : [];
  const end = back ? back.split(":") : [];
  const fill = rest.includes("::") ? new Array<string>(8 - front.length - end.length).fill("0") : [];
  const groups = [...front, ...fill, ...end].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => !Number.isNaN(g)) ? groups : undefined;
}

/**
 * Whether `host` is `localhost` or a loopback/private address literal: IPv4 127/8, 10/8, 172.16/12,
 * 192.168/16, IPv6 `::1` and `fc00::/7`, or an IPv4-mapped IPv6 address of one of those IPv4 ranges.
 * Only literals are parsed (no DNS), so any other hostname is "no": it could resolve anywhere.
 */
export function isLocalOrPrivateHost(host: string): boolean {
  const name = host.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "").toLowerCase();
  if (name === "localhost") return true;
  const v4 = parseIPv4(name);
  if (v4) return isPrivateIPv4(v4);
  const v6 = parseIPv6(name);
  if (!v6) return false;
  if (v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1) return true;
  if ((v6[0] & 0xfe00) === 0xfc00) return true;
  const mapped = v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff;
  return mapped && isPrivateIPv4([v6[6] >> 8, v6[6] & 0xff, v6[7] >> 8, v6[7] & 0xff]);
}
