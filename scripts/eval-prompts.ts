/**
 * Prompt evaluation (`pnpm run eval:prompts`, roadmap PR-3).
 *
 * Opt-in, like `accept:live`: without `EVAL_MODELS` it prints one "skipped"
 * line and exits 0. With it, about 30 scenarios run through the real inbound
 * pipeline (`InboundPipeline` over an in-memory database, a fake channel and
 * the real `ToolExecutor`) against every configured model, and a Markdown
 * scorecard is written. Checks are deterministic: reply language, no claimed
 * action without the tool call, refusal without the capability, a follow-up
 * that uses the session transcript, and the current time from the prompt.
 *
 * Variables (this script only; the service never reads them):
 *   EVAL_MODELS               comma-separated labels, e.g. "gpt,claude"
 *   EVAL_<LABEL>_PROTOCOL     openai | openai-responses | anthropic | gemini
 *   EVAL_<LABEL>_BASE_URL     provider base URL (preset labels have a default)
 *   EVAL_<LABEL>_API_KEY      API key; never printed or written
 *   EVAL_<LABEL>_MODEL        model id
 *   EVAL_ONLY                 scenario ids or families, comma-separated
 *   EVAL_CONCURRENCY          scenarios at a time per model (default 2)
 *   EVAL_TIMEOUT_SEC          time limit of one turn (default 90)
 *   EVAL_OUT                  scorecard path (default eval-results/prompts-<UTC timestamp>.md)
 *   EVAL_STRICT=1             exit 1 when any check fails
 * <LABEL> is the label upper-cased, every other character "_". The scorecard
 * names a model by label, protocol and model id only. `--help` prints the
 * details, `--list` the scenarios. Code lives in `scripts/eval/`.
 */
import { setLogSink } from "../src/logger";
import { runCli } from "./eval/cli";

export { runCli };

if (import.meta.main) {
  // The pipeline's own log lines would bury the progress output.
  setLogSink(() => undefined);
  process.exitCode = await runCli(process.argv.slice(2), process.env);
}
