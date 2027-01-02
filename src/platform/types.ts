/**
 * Contract implemented by both `./node.js` (the `ws` package) and
 * `./browser.js` (the global `WebSocket`). Transports only depend on this
 * shape, never on a concrete WebSocket implementation.
 */
export interface PlatformWebSocket {
  readonly url: string;
  readonly isOpen: boolean;
  onOpen(handler: () => void): void;
  onMessage(handler: (data: string | Uint8Array) => void): void;
  onClose(handler: (code: number, reason: string) => void): void;
  onError(handler: (error: Error) => void): void;
  send(data: string | Uint8Array): Promise<void>;
  close(): void;
  terminate(): void;
}

/**
 * Where a web page keeps this client's Noise secrets: its static private key
 * and the cached pre-shared key. Set with `setNoiseKeyPersistence`.
 *
 * - `"session"` (the default): `sessionStorage`. The key survives a reload and
 *   ends with the tab. A script running in that tab can still read it.
 * - `"memory"`: nowhere a script can look it up. The key ends with the page, a
 *   reload included.
 * - `"persistent"`: `localStorage`, as every version before this setting did.
 *   The key survives the browser closing, and any script on the page's origin
 *   can read it for as long as it is there.
 *
 * A hub pins the first key a connection presents, so a page that comes back
 * with a new key is refused (`ThalovantClientKeyRejectedError`) until the
 * connection is paired again. Node ignores the setting: its key is a file.
 */
export type NoiseKeyPersistence = "session" | "memory" | "persistent";
