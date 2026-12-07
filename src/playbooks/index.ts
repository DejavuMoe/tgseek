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
export {
  autofillSecrets,
  DEFAULT_TEMPLATE_CRON,
  describeTemplate,
  TemplateError,
  type TemplateFieldView,
  type TemplateSecretView,
  type TemplateVault,
  type TemplateView,
  VAULT_LOCATION,
  validateTemplateParams,
} from "./templates";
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
  type PlaybookSecretRequirement,
  type PlaybookSetup,
  type PlaybookSetupField,
} from "./types";

/** Playbooks compiled into the binary (§12.3.4), registered by the `playbooks-builtin` plugin. */
export const BUILTIN_PLAYBOOKS: readonly AnyPlaybookDefinition[] = Object.freeze([githubSecurityWatch, httpJsonWatch]);
