/**
 * Knowledge-base imports that run in the background. An upload or a web page can take a while (a PDF is
 * transcribed by a model, about a minute), so the drawer closes at once and the knowledge panel shows the
 * progress; the import keeps running when the operator switches scopes or tabs, and a toast reports the end.
 */
import { errorText } from "../../lib/api";
import { t } from "../../lib/i18n.svelte";
import type { KbImportResult } from "../../lib/types";
import { toast } from "../../lib/ui.svelte";

export interface KbImportJob {
  id: number;
  scope: string;
  /** The file name or the address, as the operator gave it. */
  name: string;
  /** A PDF goes through a model and takes longer. */
  pdf: boolean;
  startedAt: number;
}

/** `done` grows by one whenever an import ends, so open panels know to reload their lists. */
export const kbImports = $state<{ jobs: KbImportJob[]; done: number }>({ jobs: [], done: 0 });

let seq = 0;

export function startImport(scope: string, name: string, pdf: boolean, run: () => Promise<KbImportResult>): void {
  const job: KbImportJob = { id: ++seq, scope, name, pdf, startedAt: Date.now() };
  kbImports.jobs.push(job);
  run().then(
    (result) => toast(t(result.replaced ? "kbi.replaced" : "kbi.done", { path: result.document.path })),
    (err) => toast(t("kbi.failed", { name, error: errorText(err) }), "danger"),
  ).finally(() => {
    kbImports.jobs = kbImports.jobs.filter((item) => item.id !== job.id);
    kbImports.done++;
  });
}
