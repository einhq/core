/** The longest reason a close frame carries, in bytes of UTF-8: `WebSocket.close` throws on a longer one. */
const MAX_REASON_BYTES = 123;

/** `reason`, cut to what a close frame carries, between two characters. */
export function closeReason(reason: string): string {
  const bytes = new Uint8Array(MAX_REASON_BYTES);
  const { read } = new TextEncoder().encodeInto(reason, bytes);
  return reason.slice(0, read);
}
