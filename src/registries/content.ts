/** Content handed to a registry whole or as it comes: its bytes, or a stream of them. */
export type Content = Uint8Array | ReadableStream<Uint8Array>;

/** The chunks of `content`, in order. Leaving off before the last one cancels a stream. */
export async function* contentChunks(content: Content): AsyncGenerator<Uint8Array> {
  if (content instanceof Uint8Array) yield content;
  else yield* content;
}

/** All of `content` as one array of its own, which nothing else holds. */
export async function contentBytes(content: Content): Promise<Uint8Array> {
  if (content instanceof Uint8Array) return content.slice();
  const chunks = await Array.fromAsync(content, (chunk) => chunk.slice());
  const bytes = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}
