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
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      onActivity?.();
      // Line ends are LF, CRLF or a lone CR; a CR at the very end may still be half of a CRLF.
      buffer += decoder.decode(value, { stream: true });
      let text = buffer.replace(/\r\n/g, "\n");
      let held = "";
      if (text.endsWith("\r")) {
        held = "\r";
        text = text.slice(0, -1);
      }
      text = text.replace(/\r/g, "\n");
      let end: number;
      while ((end = text.indexOf("\n\n")) >= 0) {
        if (end > MAX_SSE_EVENT_BYTES) throw new SseError("stream event exceeds the size limit");
        const event = parseBlock(text.slice(0, end));
        text = text.slice(end + 2);
        if (event) yield event;
      }
      buffer = text + held;
      if (buffer.length > MAX_SSE_EVENT_BYTES) throw new SseError("stream event exceeds the size limit");
    }
    buffer += decoder.decode();
    const last = parseBlock(buffer.replace(/\r\n?/g, "\n").trim());
    if (last) yield last;
  } finally {
    // Stops the download when the consumer leaves early or an error ends the loop.
    await reader.cancel().catch(() => {});
  }
}
