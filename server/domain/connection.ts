import { BlockList, isIP } from "node:net";
import { z } from "zod";

export const Protocol = z.enum(["http", "https"]);
export type Protocol = z.infer<typeof Protocol>;

export const Node = z.object({
  host: z.string().min(1).meta({ description: "Host name or IP address." }),
  port: z.int().min(1).max(65535).meta({ description: "Port." }),
  protocol: Protocol.meta({ description: "Protocol." }),
  path: z.string().optional().meta({ description: "Path prefix, for a cluster behind a reverse proxy." }),
});
export type Node = z.infer<typeof Node>;

export const Nodes = z.array(Node).nonempty();

export const CONNECTION_TIMEOUT_SECONDS = 10;
export type Nodes = z.infer<typeof Nodes>;

export const ConnectionKind = z.enum(["SELF_HOSTED", "MERCHANT_CLOUD", "MANAGED"]);
export type ConnectionKind = z.infer<typeof ConnectionKind>;

export const ConnectionStatus = z.enum(["UNCONFIGURED", "CONNECTING", "READY", "DEGRADED", "ERROR"]);
export type ConnectionStatus = z.infer<typeof ConnectionStatus>;

export const NAMESPACE_PATTERN = /^[a-z][a-z0-9]{0,23}$/;

export const Namespace = z.string().regex(NAMESPACE_PATTERN);
export type Namespace = z.infer<typeof Namespace>;

export const isCloudHost = (host: string): boolean => host.toLowerCase().endsWith(".typesense.net");

// loopback, private, link-local and shared address space
const privateRanges = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  privateRanges.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
] as const) {
  privateRanges.addSubnet(network, prefix, "ipv6");
}

const PRIVATE_NAMES = new Set(["localhost", "host.docker.internal"]);

// the url parser canonicalises shorthand addresses such as 127.1 and 2130706433 the way node resolves them
const canonicalHost = (host: string): string => {
  const canonical = URL.parse(`http://${host}`)?.hostname ?? host.toLowerCase();
  return canonical.startsWith("[") && canonical.endsWith("]") ? canonical.slice(1, -1) : canonical;
};

export const isPrivateHost = (host: string): boolean => {
  const name = canonicalHost(host);
  switch (isIP(name)) {
    case 4:
      return privateRanges.check(name, "ipv4");
    case 6:
      return privateRanges.check(name, "ipv6");
    default:
      return PRIVATE_NAMES.has(name) || name.endsWith(".local");
  }
};

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

// a secure context trusts these, an https page may call them over http
export const isLoopbackHost = (host: string): boolean => {
  const name = canonicalHost(host);
  switch (isIP(name)) {
    case 4:
      return loopback.check(name, "ipv4");
    case 6:
      return loopback.check(name, "ipv6");
    default:
      return name === "localhost" || name.endsWith(".localhost");
  }
};
