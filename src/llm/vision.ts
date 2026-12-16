import type { Repos } from "../db/repo";
import { loadFallbackState } from "./fallback";
import { modelSupportsVision, PROVIDER_PRESETS } from "./presets";

/** Whether the chat model and every backup that may answer in its place can see an image a tool hands them. */
export function turnModelsSeeImages(repos: Repos): boolean {
  const { providers } = repos;
  const chat = providers.getSlot("chat");
  if (!chat) return false;
  const provider = providers.get(chat.providerId);
  if (!provider?.enabled) return false;
  const fallback = loadFallbackState(repos);
  const targets = fallback.mode === "off" ? [chat] : [chat, ...fallback.backups];
  // The registry may change targets between tool rounds while replaying the same messages.
  return targets.every(({ providerId, modelId }) => {
    const target = providers.get(providerId);
    if (!target?.enabled) return true;
    const model = providers.getModel(providerId, modelId);
    const hint = Object.hasOwn(PROVIDER_PRESETS, providerId) ? providerId : model?.protocol ?? target.protocol;
    return modelSupportsVision(hint, modelId, model?.supportsVision ?? undefined);
  });
}
