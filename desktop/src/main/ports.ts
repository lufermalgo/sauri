// Loopback ports (Requirement 3.6) and the check that none is taken before anything starts (3.7).
import net from "node:net";
import { currentPlatform, type Platform, type PortRange } from "./platform/index.ts";

/**
 * Base of the installed app's block (41750–41755): uncommon, so it does not collide with the usual development
 * ports, and below the macOS and Windows ephemeral range (49152–65535), so the system never hands one of these ports
 * to an outgoing connection. Linux's range covers it, so the .deb reserves the block in the kernel instead (D-010).
 */
export const DEFAULT_API_PORT = 41750;

export interface PortPlan {
  api: number;
  asr: number;
  diar: number;
  llm: number;
  llama: number;
  host: number;
}

/** Every port derives from the API's: the engines, llama-server and the host service follow it (+1 to +5). */
export function portPlan(apiPort = DEFAULT_API_PORT): PortPlan {
  if (!Number.isInteger(apiPort) || apiPort < 1024 || apiPort > 65530) throw new RangeError("invalid_api_port");
  return { api: apiPort, asr: apiPort + 1, diar: apiPort + 2, llm: apiPort + 3, llama: apiPort + 4, host: apiPort + 5 };
}

/** Ports Sauri must own before starting: the whole block. */
export function portsToCheck(plan: PortPlan): number[] {
  return [plan.api, plan.asr, plan.diar, plan.llm, plan.llama, plan.host].sort((a, b) => a - b);
}

function canBind(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

/** Something answers on the port: a wildcard listener (`*:port`) does not stop a loopback bind on macOS. */
function accepting(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (value: boolean) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(1000, () => done(true));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export async function isPortFree(port: number, host = "127.0.0.1"): Promise<boolean> {
  return !(await accepting(port, host)) && (await canBind(port, host));
}

export async function busyPorts(ports: number[], host = "127.0.0.1"): Promise<number[]> {
  const free = await Promise.all(ports.map((port) => isPortFree(port, host)));
  return ports.filter((_, index) => !free[index]);
}

/** The ports of `ports` that fall inside one of `ranges` (both ends included). */
export function portsInRanges(ports: number[], ranges: PortRange[]): number[] {
  return ports.filter((port) => ranges.some((range) => port >= range.start && port <= range.end));
}

/**
 * Ports Sauri cannot use: taken by another program, or reserved by the system (Windows keeps ranges for Hyper-V and
 * others even while nothing listens there). Sorted, each once.
 */
export async function unavailablePorts(
  ports: number[],
  platform: Platform = currentPlatform(),
  host = "127.0.0.1",
): Promise<number[]> {
  const [busy, ranges] = await Promise.all([busyPorts(ports, host), platform.excludedPortRanges?.() ?? []]);
  return [...new Set([...busy, ...portsInRanges(ports, ranges)])].sort((a, b) => a - b);
}
