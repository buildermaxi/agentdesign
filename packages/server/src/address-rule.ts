import { BlockList, isIPv4, isIPv6 } from "node:net";

/** Why nothing is downloaded from an address, or `null`: `refusedAddress`, `refusedRemoteAddress`. */
export type AddressRule = (address: string) => string | null;

/**
 * The addresses the app never downloads from, whoever asks: link-local ones (`169.254.0.0/16`,
 * `fe80::/10`), where a machine's cloud metadata service answers, and the metadata services that
 * sit elsewhere (`fd00:ec2::254`, `100.100.100.200`). Checked on the address a host name resolves
 * to, at connection time, and on every redirect. Loopback and other private addresses are allowed:
 * an agent often designs from a local dev server.
 *
 * An IPv4 address written inside an IPv6 one (`::ffff:169.254.169.254`, `64:ff9b::…`) is checked
 * as that IPv4 address. Returns why the address is refused, or `null`.
 */
export function refusedAddress(address: string): string | null {
  const bare = withoutBrackets(address);
  if (isIPv4(bare)) return refusedIPv4(bare.split(".").map(Number));
  if (!isIPv6(bare)) return null;
  const groups = ipv6Groups(bare);
  if (groups === null) return "an IPv6 address that cannot be read";
  const [first, , , , , sixth, seventh, eighth] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if ((first & 0xffc0) === 0xfe80) return "a link-local address";
  // IPv4-mapped (`::ffff:a.b.c.d`) and the well-known NAT64 prefix (`64:ff9b::/96`).
  const mapped = groups.slice(0, 5).every((group) => group === 0) && sixth === 0xffff;
  const nat64 = first === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
  if (mapped || nat64) return refusedIPv4(embedded(seventh, eighth));
  if (groups.join(":") === [0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254].join(":")) {
    return "a cloud metadata address";
  }
  return null;
}

/**
 * The addresses a server that others reach never downloads for them: every one that is not public.
 * They asked for it from outside, and would read through it what only its machine and its network
 * may: loopback, private networks, a cloud's metadata. An IPv4 address inside an IPv6 one is checked
 * as itself. A host name is not an address: what it resolves to is checked.
 */
export function refusedRemoteAddress(address: string): string | null {
  const bare = withoutBrackets(address);
  if (isIPv4(bare)) return NOT_PUBLIC_IPV4.check(bare, "ipv4") ? NOT_PUBLIC : null;
  if (!isIPv6(bare)) return null;
  const groups = ipv6Groups(bare);
  if (groups === null) return NOT_PUBLIC;
  const plain = groups.map((group) => group.toString(16)).join(":");
  // NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`) lead to the IPv4 address they hold.
  if (NAT64.check(plain, "ipv6")) return refusedRemoteAddress(dotted(groups[6], groups[7]));
  if (groups[0] === 0x2002) return refusedRemoteAddress(dotted(groups[1], groups[2]));
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return refusedRemoteAddress(dotted(groups[6], groups[7]));
  }
  const isPublic = PUBLIC_IPV6.check(plain, "ipv6") && !NOT_PUBLIC_IPV6.check(plain, "ipv6");
  return isPublic ? null : NOT_PUBLIC;
}

const NOT_PUBLIC = "not a public address";

/** The IPv4 blocks that are not of the internet (IANA's special-purpose registry), and multicast. */
const NOT_PUBLIC_IPV4 = blocks("ipv4", [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
]);
/** The only block of IPv6 given out to the internet, and what is not of it all the same. */
const PUBLIC_IPV6 = blocks("ipv6", [["2000::", 3]]);
const NOT_PUBLIC_IPV6 = blocks("ipv6", [
  // Teredo, ORCHID, benchmarks and the other protocol assignments.
  ["2001::", 23],
  ["2001:db8::", 32],
  ["3fff::", 20],
]);
const NAT64 = blocks("ipv6", [["64:ff9b::", 96]]);

function blocks(
  family: "ipv4" | "ipv6",
  subnets: readonly (readonly [string, number])[],
): BlockList {
  const list = new BlockList();
  for (const [net, prefix] of subnets) list.addSubnet(net, prefix, family);
  return list;
}

const dotted = (high = 0, low = 0) => embedded(high, low).join(".");

const withoutBrackets = (address: string) =>
  address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;

/** The IPv4 address held by two 16-bit groups, as four octets. */
function embedded(high: number, low: number): number[] {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff];
}

function refusedIPv4(octets: number[]): string | null {
  const [a, b, c, d] = octets;
  if (a === 169 && b === 254) return "a link-local address";
  if (a === 100 && b === 100 && c === 100 && d === 200) return "a cloud metadata address";
  return null;
}

function readGroups(part: string | undefined): number[] {
  return part === undefined || part === ""
    ? []
    : part.split(":").map((group) => parseInt(group, 16));
}

/** The eight 16-bit groups of an IPv6 address `isIPv6` accepts, a trailing IPv4 part included. */
function ipv6Groups(address: string): number[] | null {
  let text = address.split("%", 1)[0] as string;
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (isIPv4(tail)) {
    const [a, b, c, d] = tail.split(".").map(Number) as [number, number, number, number];
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = readGroups(halves[0]);
  const rest = readGroups(halves[1]);
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = [...head, ...Array.from({ length: missing }, () => 0), ...rest];
  return groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff)
    ? groups
    : null;
}
