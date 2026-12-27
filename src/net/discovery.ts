/**
 * Pure parsing for LAN discovery payloads and the manual `IP:端口` entry.
 *
 * The native plugin sends/receives the UDP datagrams; these helpers decide whether a reply is a
 * well-formed 揭棋 room and whether what the player typed is a usable endpoint. Kept free of DOM /
 * sockets so both are unit-tested.
 */

import type { GameMode } from '../core/types';
import type { DiscoveredRoom } from './transport';

export const DEFAULT_PORT = 44721;
export const DISCOVERY_PORT = 44722;
export const DISCOVERY_APP = 'jieqi';
export const DISCOVERY_PROTO = 1;

const MODES: readonly GameMode[] = ['standard', 'mixed', 'fog'];

/** Parses `1.2.3.4:44721`, `myhost:44721` or a bare IPv4 (default port). Returns null when unusable. */
export function parseEndpoint(input: string): { host: string; port: number } | null {
  const text = input.trim();
  if (!text) return null;
  const at = text.lastIndexOf(':');
  let host = text;
  let portText = String(DEFAULT_PORT);
  if (at >= 0) {
    host = text.slice(0, at);
    portText = text.slice(at + 1);
  }
  if (!/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host) || host.length > 253) return null;
  if (!/^[0-9]{1,5}$/.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

/** Validates one reply from the UDP discovery responder; `fromHost` is the packet's source address. */
export function parseDiscoveryReply(raw: unknown, fromHost: string): DiscoveredRoom | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.app !== DISCOVERY_APP || r.proto !== DISCOVERY_PROTO) return null;
  if (typeof r.port !== 'number' || !Number.isInteger(r.port) || r.port < 1 || r.port > 65535) return null;
  if (typeof r.mode !== 'string' || !(MODES as readonly string[]).includes(r.mode)) return null;
  const name = typeof r.name === 'string' && r.name.length <= 32 && r.name.trim().length > 0
    ? r.name.trim()
    : '揭棋房间';
  if (typeof fromHost !== 'string' || fromHost.length === 0 || fromHost.length > 64) return null;
  return { host: fromHost, port: r.port, mode: r.mode as GameMode, name };
}

/** Turns the native discovery list (raw reply + source host) into rooms, dropping garbage. */
export function parseDiscoveryReplies(
  raw: ReadonlyArray<{ host: string; payload: unknown }>,
): DiscoveredRoom[] {
  const out: DiscoveredRoom[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const room = parseDiscoveryReply(item.payload, item.host);
    if (!room) continue;
    const key = `${room.host}:${room.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(room);
  }
  return out;
}

/** The probe the guest broadcasts; the native responder answers with the host's room JSON. */
export const DISCOVERY_PROBE = JSON.stringify({ app: DISCOVERY_APP, proto: DISCOVERY_PROTO, probe: 1 });
