<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import { api, errorText } from "../../lib/api";
  import type { Playbook, PluginView, Secret } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  let { secret, playbooks, plugins = [], onclose, onsaved }: {
    secret: Secret | null; playbooks: Playbook[];
    /** Extension plugins; each is authorized as `plugin:<id>`. */
    plugins?: PluginView[];
    onclose: () => void; onsaved: () => void;
  } = $props();

  // What each template asks for: the kind fills itself in, the hint explains the token.
  const required = playbooks.flatMap((pb) => pb.secrets.map((s) => ({ playbookId: pb.id, kind: s.kind, hint: s.hint, label: s.label })));
  const KINDS = [...new Set([...required.map((r) => r.kind), "bearer", "api_key", "basic"])];
  const needFor = (ids: string[]) => required.find((r) => ids.includes(r.playbookId));

  let allowed = $state<string[]>(secret?.allowedPlaybooks ?? (playbooks[0] ? [playbooks[0].id] : []));
  let name = $state(secret?.name ?? "");
  let kind = $state(secret?.kind ?? needFor(allowed)?.kind ?? "github_pat");
  let kindTouched = $state(secret !== null);
  let value = $state("");
  let busy = $state(false);
  let error = $state("");

  const need = $derived(needFor(allowed));
  // Consumers saved on this secret that no live template or plugin answers to right now
  // (their plugin is switched off). They stay listed and checked so replacing the value keeps them.
  const known = new Set([...playbooks.map((pb) => pb.id), ...plugins.map((p) => "plugin:" + p.id)]);
  const dormant = (secret?.allowedPlaybooks ?? []).filter((id) => !known.has(id));

  function toggle(id: string, on: boolean) {
    allowed = on ? [...allowed, id] : allowed.filter((x) => x !== id);
    if (!kindTouched) kind = needFor(allowed)?.kind ?? kind;
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!allowed.length) { error = "至少选择一个可以使用它的模板或插件。"; return; }
    busy = true;
    error = "";
    try {
      await api("secrets", "POST", { name: name.trim(), kind: kind.trim(), value, allowedPlaybooks: allowed });
      value = "";
      toast((secret ? "已替换 " : "已保存 ") + name.trim());
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={secret ? "替换凭据" : "添加凭据"} subtitle={secret ? secret.name + "：输入新值覆盖旧值" : "明文只在保存时传输一次，之后无法再查看"} {onclose}>
  <form id="secret-form" class="form" onsubmit={save}>
    <Field label="名称" hint="小写字母、数字、连字符，任务里用这个名字引用它。">
      <input class="input mono" bind:value={name} readonly={secret !== null} placeholder="github-ro-pat" required />
    </Field>
    <Field label={need?.label ?? "值"} hint={need?.hint ?? ""}>
      <input class="input mono" type="password" bind:value={value} autocomplete="off" placeholder={secret ? "输入新值" : "粘贴 Token"} required />
    </Field>
    <Field label="可以使用它的模板和插件" group hint="只有勾选的模板和插件在运行时能读取这条凭据。">
      <div class="check-list">
        {#each playbooks as pb (pb.id)}
          <label class="check"><input type="checkbox" checked={allowed.includes(pb.id)} onchange={(e) => toggle(pb.id, e.currentTarget.checked)} />{pb.title}<span class="check-meta mono">{pb.id}</span></label>
        {/each}
        {#each plugins as p (p.id)}
          {@const consumer = "plugin:" + p.id}
          <label class="check"><input type="checkbox" checked={allowed.includes(consumer)} onchange={(e) => toggle(consumer, e.currentTarget.checked)} />{p.name}<span class="check-meta mono">{consumer}</span></label>
        {/each}
        {#each dormant as id (id)}
          <label class="check" title="提供它的插件当前已停用，授权会保留，重新启用后继续有效">
            <input type="checkbox" checked={allowed.includes(id)} onchange={(e) => toggle(id, e.currentTarget.checked)} />{id === "*" ? "全部模板" : id}
            <span class="check-meta">{id === "*" ? "通配" : "插件已停用，授权保留"}</span>
          </label>
        {/each}
        {#if !playbooks.length && !plugins.length && !dormant.length}<span class="check fg-3">没有可以授权的任务模板或插件。</span>{/if}
      </div>
    </Field>
    <Field label="类型" hint="按勾选的模板自动填写，一般不用改。">
      <input class="input mono" bind:value={kind} list="secret-kinds" oninput={() => (kindTouched = true)} required />
      <datalist id="secret-kinds">{#each KINDS as k (k)}<option value={k}></option>{/each}</datalist>
    </Field>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="submit" form="secret-form" disabled={busy || !value}>{busy ? "保存中…" : secret ? "替换凭据" : "保存凭据"}</button>
  {/snippet}
</Drawer>
