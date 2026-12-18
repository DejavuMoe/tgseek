/**
 * Server-sent events, parsed by hand (https://html.spec.whatwg.org/multipage/server-sent-events.html).
 * Only what model providers send is kept: the event name and the data lines.
 */

export interface SseEvent {
  /** The `event:` field; empty when the provider sends bare `data:` lines. */
  event: string;
  /** The `data:` lines of the event joined with a newline. */
  data: string;
}

export class SseError extends Error {
  override name = "SseError";
}

/** One event may carry a whole encrypted reasoning item; anything larger is not a model stream. */
export const MAX_SSE_EVENT_BYTES = 8 * 1024 * 1024;

function parseBlock(block: string): SseEvent | null {
  let event = "";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue; // a comment, used as a keep-alive
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  return data.length || event ? { event, data: data.join("\n") } : null;
}

/**
 * Yields the events of a response body as they arrive. `onActivity` is called
 * for every chunk of bytes, keep-alive comments included, so a caller can tell
 * a slow answer from a dead connection.
 */
export async function* sseEvents(body: ReadableStream<Uint8Array>, onActivity?: () => void): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = "";
  let bytes = 0;
  let skipLF = false;
  let lineEmpty = true;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      onActivity?.();
      // CR terminates a line immediately. A following LF, even in another chunk, belongs to it.
      let start = 0;
      for (let i = 0; i < value.length; i++) {
        const byte = value[i];
        if (skipLF) {
          skipLF = false;
          if (byte === 10) {
            if (bytes) bytes++; // CRLF between data lines occupies two wire bytes.
            start = i + 1;
            continue;
          }
        }
        if (byte !== 10 && byte !== 13) {
          lineEmpty = false;
          if (++bytes > MAX_SSE_EVENT_BYTES) throw new SseError("stream event exceeds the size limit");
          continue;
        }
        skipLF = byte === 13;
        buffer += decoder.decode(value.subarray(start, i));
        start = i + 1;
        if (lineEmpty) {
          const event = parseBlock(buffer);
          buffer = "";
          bytes = 0;
          if (event) yield event;
        } else {
          buffer += "\n";
          bytes++;
          lineEmpty = true;
        }
      }
      buffer += decoder.decode(value.subarray(start), { stream: true });
    }
    const last = parseBlock(buffer + decoder.decode());
    if (last) yield last;
  } finally {
    // Stops the download when the consumer leaves early or an error ends the loop.
    await reader.cancel().catch(() => {});
  }
}
