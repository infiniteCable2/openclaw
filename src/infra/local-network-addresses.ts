import { isIPv4 } from "node:net";

function ipv4Value(address: string): number {
  return address.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
}

function isPrivateLanAddress(address: string): boolean {
  return isIPv4(address) && /^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/u.test(address);
}

export function parseLocalNetworkSubnet(cidr: string): { start: number; end: number } | undefined {
  const [, address, prefix] = /^([^/]+)\/(2[4-9]|30)$/u.exec(cidr) ?? [];
  if (!address || !prefix || !isPrivateLanAddress(address)) {
    return undefined;
  }
  const start = ipv4Value(address);
  const size = 2 ** (32 - Number(prefix));
  return start % size === 0 ? { start, end: start + size - 1 } : undefined;
}

export function isLocalNetworkHost(
  address: string,
  subnet: ReturnType<typeof parseLocalNetworkSubnet>,
): boolean {
  if (!subnet || !isPrivateLanAddress(address)) {
    return false;
  }
  const value = ipv4Value(address);
  return value > subnet.start && value < subnet.end;
}
