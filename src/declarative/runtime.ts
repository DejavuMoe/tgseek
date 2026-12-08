import { z } from "zod";
import { AdvisoryLookupClient, GitHubReadOnlyClient, GITHUB_API_BASE } from "../connectors";
import { runAgentLoop } from "../llm/agent-loop";
import { PlaybookAbortError, type PlaybookContext } from "../playbooks/types";
import { definePlugin, defineTool, formatLocal, getJsonPath, isValidTimeZone, mdText, sha256Hex } from "../sdk";
import { createHttp, toDeclarativePluginDefinition } from "../sdk/runtime";
import type { ExtensionPlaybookContext, PluginHttp, PluginHttpAuth } from "../sdk/types";
import { SECRET_NAME_RE } from "../secrets/vault";
import { parseFeed } from "../web/extract";
import { MAX_MANIFEST_BYTES, urlParams, type DeclarativePlaybookSpec, type DeclarativePluginManifest, type DeclarativeTemplateManifest } from "./schema";

const textArg = z.string().min(1).max(2_048);
const noteKey = z.string().trim().min(1).max(100);
const repoName = z.string().regex(/^[\w-][\w.-]{0,99}\/[\w-][\w.-]{0,99}$/);
type Params = Record<string, string | undefined>;
type Auth = { secretParam?: string; secretName?: string; header?: string; scheme?: string };

function bindAuth(auth: Auth | undefined, params: Params) {
  if (!auth) return undefined;
  const secret = auth.secretName ?? params[auth.secretParam!];
  if (!secret) return undefined;
  return { secret: z.string().regex(SECRET_NAME_RE).parse(secret), header: auth.header, scheme: auth.scheme };
}

function urlWithParams(url: string, params: Params): string {
  return url.replace(/\{(\w+)\}/g, (_, key: string) => encodeURIComponent(params[key]!));
}

function select(value: unknown, path?: string) {
  const selected = getJsonPath(value, path ?? "");
  if (selected === undefined) throw new Error("JSON path does not exist");
  return selected;
}

async function getJson(http: PluginHttp, url: string, signal?: AbortSignal, auth?: PluginHttpAuth) {
  const response = await http.getJson(url, { auth, signal, maxBytes: MAX_MANIFEST_BYTES });
  if (!response.ok) throw new Error(`Upstream returned HTTP ${response.status}`);
  return response.data;
}

export function compilePlugin(manifest: DeclarativePluginManifest) {
  const config = z.object(Object.fromEntries(Object.entries(manifest.configSchema ?? {}).map(([key, field]) => {
    if (field.type === "number") return [key, field.default === undefined ? z.number().optional() : z.number().default(field.default)];
    if (field.type === "boolean") return [key, field.default === undefined ? z.boolean().optional() : z.boolean().default(field.default)];
    const schema = z.string().max(4_096);
    return [key, field.default === undefined ? schema.optional() : schema.default(field.default)];
  })));
  return toDeclarativePluginDefinition(definePlugin({
    ...manifest,
    config,
    templateIds: manifest.playbooks?.map((p) => p.id),
    setup(api) {
      const configured = (param: string) => {
        const value = api.config[param];
        return value === undefined ? undefined : String(value);
      };
      for (const tool of manifest.tools ?? []) {
        switch (tool.primitive) {
          case "kv-notes":
            api.tool(defineTool({
              ...tool,
              schema: z.object({ action: z.enum(["add", "list", "remove"]), key: noteKey.optional(), text: z.string().trim().min(1).max(1_000).optional() }),
              async execute(args, { storage }) {
                const prefix = `notes:${tool.name}:`;
                if (args.action === "list") {
                  const keys = storage.keys(prefix);
                  const notes = keys.slice(0, 50).map((key) => ({ key: key.slice(prefix.length), text: storage.get<string>(key) }));
                  return { notes, total: keys.length };
                }
                const key = prefix + noteKey.parse(args.key);
                if (args.action === "remove") return { removed: storage.delete(key) };
                storage.set(key, z.string().trim().min(1).max(1_000).parse(args.text));
                return { saved: true };
              },
            }));
            break;
          case "http-get-json": {
            const params = urlParams(tool.url);
            const secretParam = tool.auth?.secretParam;
            const field = (key: string, schema: z.ZodString) => {
              const value = configured(key);
              return [key, value === undefined ? schema : z.literal(schema.parse(value)).default(value)] as const;
            };
            api.tool(defineTool({
              ...tool,
              schema: z.object({
                ...Object.fromEntries(params.map((key) => field(key, textArg))),
                ...Object.fromEntries(secretParam ? [field(secretParam, z.string().regex(SECRET_NAME_RE))] : []),
              }),
              async execute(args, ctx) {
                const data = await getJson(ctx.http, urlWithParams(tool.url, args), ctx.signal, bindAuth(tool.auth, args));
                return { value: select(data, tool.extractPath) };
              },
            }));
            break;
          }
          case "time-format":
            api.tool(defineTool({
              ...tool,
              schema: z.object({ timestamp: z.iso.datetime({ offset: true }).optional(), timeZone: z.string().max(100).refine(isValidTimeZone).optional() }),
              async execute(args) {
                const timeZone = tool.timeZone ?? args.timeZone ?? api.timeZone;
                const formatted = formatLocal(args.timestamp ? Date.parse(args.timestamp) : Date.now(), timeZone);
                return { timeZone, value: tool.format === "date" ? formatted.slice(0, 10) : tool.format === "time" ? formatted.slice(11) : formatted };
              },
            }));
            break;
          case "json-extract":
            api.tool(defineTool({
              ...tool,
              schema: z.object({ json: z.string().max(64 * 1024), path: z.string().max(256).optional() }),
              async execute(args) { return { value: select(JSON.parse(args.json), tool.extractPath ?? args.path) }; },
            }));
        }
      }
      for (const spec of manifest.playbooks ?? []) {
        api.playbook(compilePlaybook(spec, (ctx: ExtensionPlaybookContext<Params>) => ctx, manifest.risk === "dangerous"));
      }
    },
  }));
}

type CollectorContext = Pick<ExtensionPlaybookContext<Params>, "http" | "now" | "signal" | "githubReaders" | "analysis"> & { byOwner: boolean };
type Snapshot = { marker: string; text: string; seen?: string[]; previous?: string };
const stateSchema = z.object({ marker: z.string(), seen: z.array(z.string()).max(200).optional(), sample: z.string().max(6_000).optional() });
type State = z.infer<typeof stateSchema>;

function snapshot(data: unknown, marker?: string): Snapshot {
  const json = JSON.stringify(data, null, 2);
  return { marker: marker ?? sha256Hex(json), text: json.slice(0, 6_000) };
}

async function collect(spec: DeclarativePlaybookSpec, ctx: CollectorContext, params: Params, prev: State | null): Promise<Snapshot> {
  if (spec.collector === "http-json") {
    const data = await getJson(ctx.http, urlWithParams(spec.url, params), ctx.signal, bindAuth(spec.auth, params));
    const next = snapshot(select(data, spec.extractPath));
    return { ...next, previous: prev?.sample };
  }
  if (spec.collector === "rss-feed") {
    const response = await ctx.http.getText(urlWithParams(spec.url, params), {
      headers: { accept: "application/rss+xml, application/atom+xml, application/xml, text/xml" },
      signal: ctx.signal, maxBytes: MAX_MANIFEST_BYTES,
    });
    if (!response.ok) throw new Error(`Feed returned HTTP ${response.status}`);
    const feed = parseFeed(response.text, response.url, 201);
    if (!feed) throw new Error("Expected an RSS or Atom feed");
    if (feed.items.length > 200) throw new PlaybookAbortError("Feed exceeds the 200-item collection limit");
    const known = new Set(prev?.seen);
    const entries = feed.items.map((item) => ({ item, key: sha256Hex(item.id) }));
    const fresh = entries.filter(({ key }) => !known.has(key));
    if (!fresh.length && prev) return { ...prev, text: "" };
    const seen = [...new Set([...entries.map(({ key }) => key), ...known])].slice(0, 200);
    return { ...snapshot(fresh.map(({ item }) => item), sha256Hex(JSON.stringify(seen))), seen };
  }

  const repo = spec.repo ?? repoName.parse(params.repo);
  const secret = spec.secretParam ? params[spec.secretParam] : undefined;
  if (spec.collector === "github-releases") {
    const data = z.object({ tag_name: z.string().min(1), name: z.string().nullable(), body: z.string().nullable() }).parse(
      await getJson(ctx.http, `${GITHUB_API_BASE}/repos/${repo}/releases/latest`, ctx.signal, secret ? { secret } : undefined),
    );
    return snapshot(data, data.tag_name);
  }

  const { github, advisory } = ctx.githubReaders({ secretName: secret });
  const [issues, release, alerts] = await Promise.all([
    github.listRepoIssuesAndPrsSince(repo, new Date(0).toISOString(), ctx.signal),
    ctx.http.getJson(`${GITHUB_API_BASE}/repos/${repo}/releases/latest`, { signal: ctx.signal, auth: secret ? { secret } : undefined, maxBytes: MAX_MANIFEST_BYTES }),
    secret ? github.listDependabotAlerts(repo, ctx.signal) : Promise.resolve(undefined),
  ]);
  if (!issues.ok) throw new PlaybookAbortError("GitHub issue collection failed", [issues.gap]);
  if (alerts && !alerts.ok) throw new PlaybookAbortError("GitHub alert collection failed", [alerts.gap]);
  if (issues.truncated || alerts?.truncated) throw new PlaybookAbortError("GitHub collection exceeded its page limit");
  if (!release.ok && release.status !== 404) throw new PlaybookAbortError(`GitHub releases returned HTTP ${release.status}`);
  const latest = release.ok ? z.object({ tag_name: z.string() }).parse(release.data).tag_name : null;
  const data = { repo, release: latest, issues: issues.issues, pullRequests: issues.pullRequests, alerts: alerts?.items ?? [] };
  const base = snapshot(data);
  if (prev?.marker === base.marker) return base;
  const ids = [...new Set(data.alerts.flatMap((item) => item.ghsaId ?? []))].slice(0, 5);
  const advisories = await Promise.all(ids.map((id) => advisory.lookupAdvisory(id, ctx.signal)));
  const gaps = advisories.flatMap((result) => result.gaps.filter((gap) => gap.status !== 404));
  if (gaps.length) throw new PlaybookAbortError("GitHub advisory enrichment failed", gaps);
  return snapshot({ ...data, advisories }, base.marker);
}

function compilePlaybook<C>(spec: DeclarativePlaybookSpec, context: (ctx: C) => CollectorContext, ownerOnly: boolean) {
  const placeholders = "url" in spec ? urlParams(spec.url) : spec.repo ? [] : ["repo"];
  const secrets = spec.setup.secrets ?? [];
  const fixedAuth = "auth" in spec && spec.auth?.secretName;
  const secretParams = secrets.map(({ param }) => param);
  const shape: Record<string, z.ZodType<string | undefined>> = {};
  for (const key of placeholders) {
    const choices = spec.setup.fields?.[key]?.choices;
    shape[key] = choices?.length ? z.enum([...choices]) : key === "repo" && "repo" in spec ? repoName : textArg;
  }
  for (const { param, optional } of secrets) {
    const schema = z.string().regex(SECRET_NAME_RE);
    shape[param] = optional ? schema.optional() : schema;
  }
  return {
    id: spec.id, title: spec.title, description: spec.description,
    schemaVersion: 1,
    paramsSchema: z.strictObject(shape),
    stateSchema,
    secretParams,
    setup: spec.setup,
    async collect(run: C & { params: Params }, prev: State | null) {
      const ctx = context(run);
      if ((ownerOnly || fixedAuth) && !ctx.byOwner) throw new PlaybookAbortError("This playbook requires the owner");
      return { collected: await collect(spec, ctx, run.params, prev), coverageGaps: [] };
    },
    analyze: spec.triagePrompt ? async (run: C, data: Snapshot, prev: State | null) => {
      if (data.marker === prev?.marker) return undefined;
      const result = await context(run).analysis({
        maxIterations: 1,
        messages: [{ role: "system", content: spec.triagePrompt! }, { role: "user", content: data.previous === undefined ? data.text : `Previous:\n${data.previous}\nCurrent:\n${data.text}` }],
      });
      if (result.hitIterationLimit) throw new PlaybookAbortError("Playbook analysis was incomplete");
      return result.text;
    } : undefined,
    render(_run: C, input: { collected: Snapshot; analysis: string | undefined; prevState: State | null }) {
      const { marker, seen, text } = input.collected;
      const nextState = { marker, seen, sample: spec.collector === "http-json" ? text : undefined };
      if (marker === input.prevState?.marker) return { outcome: "skipped" as const, summary: "No changes", nextState };
      const report = input.analysis || (input.collected.previous === undefined ? mdText(text, 6_000)
        : `**Previous**\n${mdText(input.collected.previous, 3_000)}\n\n**Current**\n${mdText(text, 3_000)}`);
      return {
        outcome: "deliver" as const, summary: "Collected changes", nextState,
        markdown: `## ${mdText(spec.renderHeader ?? spec.title)}\n\n${input.analysis ? mdText(report, 6_000) : report}`,
      };
    },
  };
}

export function compileTemplate(manifest: DeclarativeTemplateManifest) {
  const consumer = manifest.id;
  const def = compilePlaybook(manifest.playbook, (run: PlaybookContext<Params>): CollectorContext => ({
    byOwner: run.byOwner,
    signal: run.signal,
    now: run.now,
    http: createHttp(run.http, run.vault, consumer, run.byOwner, undefined, "template"),
    analysis: (opts) => runAgentLoop(run.llm, {
      ...opts, slot: "planner", sessionKey: `playbook:${run.job.id}`, signal: run.signal, log: run.log,
    }),
    githubReaders: ({ secretName }) => {
      if (secretName && !run.byOwner) throw new PlaybookAbortError("Only the owner may bind credentials");
      const token = secretName
        ? run.vault?.resolveForPlaybook(secretName, consumer, { url: GITHUB_API_BASE, header: "authorization" }).value
        : undefined;
      if (secretName && !token) throw new PlaybookAbortError("Vault credential unavailable");
      const options = { token, byOwner: run.byOwner };
      return { github: new GitHubReadOnlyClient(run.http, options), advisory: new AdvisoryLookupClient(run.http, { githubToken: token, byOwner: run.byOwner }) };
    },
  }), manifest.risk === "dangerous");
  return { ...def, id: manifest.id, source: "declarative" as const, version: manifest.version, secretConsumer: `template:${consumer}` };
}
