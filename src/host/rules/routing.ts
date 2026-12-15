/**
 * The rules of hostname routing that the panel and the host both keep: what a
 * route name and a players' domain may look like, how a hostname is made and
 * how the host's address range is cut into one /24 per project. No imports: it
 * is bundled into the panel and into the node runner.
 */

/** A route name is one DNS label. */
export const ROUTE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** The longest ROUTE_NAME: a DNS label's 63 characters. */
export const ROUTE_NAME_MAX = 63;
/** Routes one host takes at most. */
export const ROUTES_MAX = 1000;
/** A 63-character name, a dot and the domain fit the 253 characters of a hostname. */
export const DOMAIN_MAX = 189;

/** The port players connect to: the router's, on the host. */
export const ROUTER_PORT = 25565;
export const ROUTER_NAME = "aethera-router";
export const ROUTER_NET = "aethera-router-net";
/**
 * The bridge of ROUTER_NET on the machine. One name, whatever the network's
 * id: rules that let the router in (a CloudNet node on the panel's machine)
 * name it, and still do after routing was turned off and on. With br-, since
 * the install script's firewall takes that for Docker's. At most 15 characters.
 */
export const ROUTER_BRIDGE = "br-aethera-rt";
/** The panel refuses a start whose software it cannot tell while several PROXY kinds may still be on (#93). */
export const PROXY_KIND_UNKNOWN = "PROXY_KIND_UNKNOWN";
export const PROXY_KIND_UNKNOWN_TEXT =
  "The panel cannot tell which PROXY switch this server's software reads, and several may still be on in its folder";
/** On a server's container: the proxy kind the host reads for the proxy-protocol flag. */
export const ROUTE_PROXY_LABEL = "aethera.route.proxy";
export const ROUTING_SUBNET_DEFAULT = "10.213.0.0/16";

/**
 * A project key or identifier of a server a route may lead to: what the panel
 * makes (lower case letters, digits, dashes). So its container's name, the
 * route's backend, is only ever `aethera-mc-…` of this host, never a name
 * with a dot that Docker's DNS could hand on to the outside. At most
 * ROUTABLE_PART_MAX characters, as the guard takes a server's parts.
 */
export const ROUTABLE_PART_MAX = 64;
const ROUTABLE_PART = new RegExp(`^[a-z0-9-]{1,${ROUTABLE_PART_MAX}}$`);

export function isRoutableServer(server: { projectKey: string; identifier: string }): boolean {
  return ROUTABLE_PART.test(server.projectKey) && ROUTABLE_PART.test(server.identifier);
}

/**
 * Trimmed, lower case; null unless it is a ROUTE_NAME. Not one with two
 * dashes as its third and fourth character either: that form is reserved
 * (`xn--` is punycode, which tools show as Unicode look-alikes).
 */
export function normaliseRouteName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim().toLowerCase();
  return ROUTE_NAME.test(name) && name.slice(2, 4) !== "--" ? name : null;
}

/**
 * Trimmed, lower case, one trailing dot off; null unless it has at least two
 * labels (each a ROUTE_NAME), a last label that is not all digits (so no IP)
 * and at most DOMAIN_MAX characters.
 */
export function normaliseDomain(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let domain = value.trim().toLowerCase();
  if (domain.endsWith(".")) domain = domain.slice(0, -1);
  if (domain.length === 0 || domain.length > DOMAIN_MAX) return null;
  const labels = domain.split(".");
  if (labels.length < 2) return null;
  if (!labels.every((label) => ROUTE_NAME.test(label))) return null;
  if (/^[0-9]+$/.test(labels[labels.length - 1])) return null;
  return domain;
}

/** Whether the text holds a non-ASCII character (an internationalised name). */
export function isIdn(value: unknown): boolean {
  return typeof value === "string" && /[^\x00-\x7f]/.test(value);
}

export function routeHostname(name: string, domain: string): string {
  return `${name}.${domain}`;
}

/** Whether the domains are equal or one lies inside the other. */
export function domainsOverlap(a: string, b: string): boolean {
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

/** The network a project's routed servers share with the router. */
export function routeNetworkName(projectKey: string): string {
  return `aethera-route-${projectKey}`;
}

/** An IPv4 range, its base as a 32-bit number. */
export interface RoutingRange {
  base: number;
  prefix: number;
}

const SUBNET_ERROR = "AETHERA_ROUTING_SUBNET is not an IPv4 range from /16 to /22: ";

/** The range the host cuts project subnets from; unset or empty is the default. Throws for anything but a /16 to /22 on its boundary. */
export function parseRoutingSubnet(value: string | undefined): RoutingRange {
  const text = value === undefined || value.trim() === "" ? ROUTING_SUBNET_DEFAULT : value.trim();
  const fail = () => new Error(`${SUBNET_ERROR}${text}`);
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(text);
  if (!match) throw fail();
  const octets = match.slice(1, 5).map(Number);
  const prefix = Number(match[5]);
  if (octets.some((octet) => octet > 255) || prefix < 16 || prefix > 22) throw fail();
  const base = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  const size = 2 ** (32 - prefix);
  if (base % size !== 0) throw fail();
  return { base, prefix };
}

export interface ProjectSubnet {
  subnet: string;
  gateway: string;
  /** Where Docker hands out addresses: the upper half, so the router's stays free. */
  ipRange: string;
  router: string;
}

function dotted(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

/** The index-th /24 of the range; null past its end. */
export function projectSubnet(range: RoutingRange, index: number): ProjectSubnet | null {
  if (!Number.isInteger(index) || index < 0 || index >= 2 ** (24 - range.prefix)) return null;
  const net = range.base + index * 256;
  return {
    subnet: `${dotted(net)}/24`,
    gateway: dotted(net + 1),
    ipRange: `${dotted(net + 128)}/25`,
    router: dotted(net + 2),
  };
}
