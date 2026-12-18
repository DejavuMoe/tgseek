import type { Repos } from "../db/repo";
import { fallbackTargets } from "./fallback";
import { modelCapabilities } from "./model-catalog";

/** Whether the chat model and every backup that may answer in its place can see an image a tool hands them. */
export function turnModelsSeeImages(repos: Repos): boolean {
  const { providers } = repos;
  const chat = providers.getSlot("chat");
  if (!chat) return false;
  const provider = providers.get(chat.providerId);
  if (!provider?.enabled) return false;
  const targets = [chat, ...fallbackTargets(repos, chat)];
  // The registry may change targets between tool rounds while replaying the same messages.
  return targets.every(({ providerId, modelId }) => {
    const target = providers.get(providerId);
    if (!target?.enabled) return true;
    const model = providers.getModel(providerId, modelId);
    return modelCapabilities({ id: providerId, protocol: model?.protocol ?? target.protocol }, modelId, model).vision;
  });
}
