import { githubSecurityWatch } from "./github-security-watch";
import { httpJsonWatch } from "./http-json-watch";
import type { AnyPlaybookDefinition } from "./types";

export {
  ASSESSMENT_LABELS,
  GITHUB_SECURITY_WATCH_ID,
  githubSecurityWatch,
  GithubWatchParams,
  GithubWatchState,
} from "./github-security-watch";
export { getPath, HTTP_JSON_WATCH_ID, httpJsonWatch, HttpJsonWatchParams, HttpJsonWatchState } from "./http-json-watch";
export { PLAYBOOK_COLLAPSE_AFTER_ROWS, PlaybookRunner, type PlaybookRunnerDeps } from "./runner";
export {
  type AnyPlaybookDefinition,
  PlaybookAbortError,
  type PlaybookCollectResult,
  type PlaybookContext,
  type PlaybookDefinition,
  PlaybookRegistry,
  type PlaybookRender,
  type PlaybookRunResult,
} from "./types";

/** Playbooks compiled into the binary (§12.3.4), registered by the `playbooks-builtin` plugin. */
export const BUILTIN_PLAYBOOKS: readonly AnyPlaybookDefinition[] = Object.freeze([githubSecurityWatch, httpJsonWatch]);
