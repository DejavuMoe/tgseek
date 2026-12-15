/**
 * Scans that a regular expression would do in quadratic time on hostile input: a search such as `\s*$` or
 * `[ \t]+\n` is retried from every position of a long run that does not end the way the pattern wants, so a
 * small document of spaces could stall the service for minutes. These read each character once.
 */

const SPACE = /\s/;

/** How many whitespace characters `text` ends with. */
export function trailingSpace(text: string): number {
  let at = text.length;
  while (at > 0 && SPACE.test(text[at - 1]!)) at--;
  return text.length - at;
}

/** `text` without the spaces and tabs before each line break (the last line keeps its own). */
export function trimLineEnds(text: string): string {
  if (!text.includes("\n")) return text;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i]!;
    let end = line.length;
    while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
    if (end < line.length) lines[i] = line.slice(0, end);
  }
  return lines.join("\n");
}

/** The run of ASCII letters `text` ends with (empty when it ends with something else). */
export function trailingLetters(text: string): string {
  let at = text.length;
  while (at > 0) {
    const code = text.charCodeAt(at - 1);
    if (!((code >= 65 && code <= 90) || (code >= 97 && code <= 122))) break;
    at--;
  }
  return text.slice(at);
}

/** A heading's text without trailing spaces and without its closing hashes (`Title ##`). */
export function stripClosingHashes(raw: string): string {
  const blank = (ch: string | undefined) => ch === " " || ch === "\t";
  let end = raw.length;
  while (end > 0 && blank(raw[end - 1])) end--;
  let hashes = end;
  while (hashes > 0 && raw[hashes - 1] === "#") hashes--;
  if (hashes < end && hashes > 0 && blank(raw[hashes - 1])) {
    end = hashes;
    while (end > 0 && blank(raw[end - 1])) end--;
  }
  return raw.slice(0, end);
}
