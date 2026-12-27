/**
 * The wire below the protocol: whole-line message delivery. Native TCP/RFCOMM links, the browser
 * dev BroadcastChannel link and the in-memory test duplex all implement these two interfaces, so the
 * session/protocol code never knows which one it is running on.
 */

export type LinkKind = 'lan' | 'bluetooth';

/** One established byte link that delivers whole lines (no trailing newline) to the peer. */
export interface LinkTransport {
  readonly kind: LinkKind;
  /** Sends one line (must not contain `\n`) to the peer. Throws if the link is closed. */
  send(line: string): void;
  /** Registers a line listener; returns an unsubscribe function. */
  onLine(cb: (line: string) => void): () => void;
  /** Registers a close listener (`error` is a short transport code when abnormal); returns unsubscribe. */
  onClose(cb: (error?: string) => void): () => void;
  /** Closes the link. Idempotent. */
  close(): void;
}

/** The listening side of a transport (LAN server / Bluetooth RFCOMM server). */
export interface HostEndpoint {
  readonly kind: LinkKind;
  /** LAN `ip:port` entries to show the host; empty for Bluetooth (devices find each other by name). */
  readonly endpoints: readonly string[];
  /** Called once for every accepted raw connection. The session reads `join` from it. */
  onPeer(cb: (peer: LinkTransport) => void): () => void;
  /** Stops listening. Idempotent. */
  close(): void;
}

/** Room as shown in the LAN discovery list. */
export interface DiscoveredRoom {
  readonly host: string;
  readonly port: number;
  readonly mode: 'standard' | 'mixed' | 'fog';
  readonly name: string;
}

/** One paired Bluetooth device. */
export interface PairedDevice {
  readonly name: string;
  readonly address: string;
}

/** Capability descriptor shown by the lobby; `available` is false in the plain web build. */
export interface LinkCapabilities {
  readonly available: boolean;
  readonly kind: LinkKind;
  readonly reason?: string;
}
