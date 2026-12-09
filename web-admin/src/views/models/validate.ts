/** Form checks that mirror what the service accepts for providers and models, so mistakes show on the field. */

/** Provider ids: lowercase letters, digits and hyphens, starting with a letter or digit, at most 32. */
export const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** HTTP header names (RFC 9110 token characters). */
export const HEADER_NAME_RE = /^[!#$%&'*+.^_~0-9A-Za-z|-]+$/;

/**
 * What is wrong with an endpoint address: `invalid` when it is not an http(s) URL, `parts` when it carries
 * a user name, password, query or fragment (the service refuses those). Blank is for the caller to judge.
 */
export function endpointProblem(value: string): "" | "invalid" | "parts" {
  if (!value) return "";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "invalid";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "invalid";
  return url.username || url.password || url.search || url.hash ? "parts" : "";
}
