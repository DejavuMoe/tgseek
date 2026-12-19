/**
 * Speech, transcription and image backends that running plugins offer (DU-31, SDK 2.6.0). A plugin registers one
 * through `api.ttsProvider` / `sttProvider` / `imageProvider` (`permissions.automation`: `provider:<kind>`); the
 * runtime (`src/sdk/runtime.ts`) hands this registry a backend already bound to the plugin's lifetime, its
 * conversation switch and its read-only HTTP. `MultimodalClient` calls it when the operator chose the plugin for the
 * slot (`mediaPlugins`), and checks, meters and records everything that comes back: nothing here trusts the plugin.
 */
import type { PluginImageRequest, PluginSttRequest, PluginTtsRequest } from "../sdk/contract/plugin";

export const PLUGIN_MEDIA_KINDS = ["tts", "stt", "image"] as const;
export type PluginMediaKind = (typeof PLUGIN_MEDIA_KINDS)[number];

/** The request each kind of backend takes. */
export interface PluginMediaRequests {
  tts: PluginTtsRequest;
  stt: PluginSttRequest;
  image: PluginImageRequest;
}

/** One plugin's backend of one kind, as the runtime registers it. What `call` resolves with is unchecked plugin output. */
export interface PluginMediaBackend<K extends PluginMediaKind = PluginMediaKind> {
  /** The provider's own id inside the plugin, recorded as the model of the call (`default` when it names none). */
  id: string;
  name: string;
  /** Voices a speech backend lists. */
  voices?: readonly string[];
  /** Whether the plugin is switched on in a conversation; absent: everywhere. */
  enabledIn?(scopeKey: string): boolean;
  call(request: PluginMediaRequests[K], signal: AbortSignal): Promise<unknown>;
}

export interface PluginMediaProviderInfo {
  pluginId: string;
  /** `plugin:<pluginId>`: the provider id its calls are recorded under. */
  providerId: `plugin:${string}`;
  id: string;
  name: string;
  voices?: readonly string[];
}

export class PluginMediaProviders {
  private readonly backends: { [K in PluginMediaKind]: Map<string, PluginMediaBackend<K>> } = {
    tts: new Map(), stt: new Map(), image: new Map(),
  };

  /** Offers a plugin's backend of `kind`; one per plugin and kind. Returns a disposer. */
  register<K extends PluginMediaKind>(kind: K, pluginId: string, backend: PluginMediaBackend<K>): () => void {
    const map = this.backends[kind] as Map<string, PluginMediaBackend<K>>;
    if (!map) throw new Error(`unknown media provider kind ${String(kind)}`);
    if (map.has(pluginId)) throw new Error(`plugin ${pluginId}: a ${kind} provider is already registered`);
    map.set(pluginId, backend);
    return () => {
      if (map.get(pluginId) === backend) map.delete(pluginId);
    };
  }

  get<K extends PluginMediaKind>(kind: K, pluginId: string): PluginMediaBackend<K> | undefined {
    return (this.backends[kind] as Map<string, PluginMediaBackend<K>> | undefined)?.get(pluginId);
  }

  /** The backends of `kind` running plugins offer, by plugin id. */
  list(kind: PluginMediaKind): PluginMediaProviderInfo[] {
    const map = this.backends[kind] as Map<string, PluginMediaBackend> | undefined;
    return [...(map ?? [])]
      .map(([pluginId, backend]) => ({
        pluginId, providerId: `plugin:${pluginId}` as const, id: backend.id, name: backend.name,
        ...(backend.voices ? { voices: [...backend.voices] } : {}),
      }))
      .sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  }
}
