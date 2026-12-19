/**
 * The dictionary of everything the core writes for a person to read: chat
 * notices, button labels, the messages of errors shown in a chat or the
 * console. One file per area; a key starts with the name of its area.
 */
import { access } from "./access";
import { api } from "./api";
import { approval } from "./approval";
import { channels } from "./channels";
import { chat } from "./chat";
import { connectors } from "./connectors";
import { digest } from "./digest";
import { goals } from "./goals";
import { jobs } from "./jobs";
import { learning } from "./learning";
import { llm } from "./llm";
import { misc } from "./misc";
import { net } from "./net";
import { plugins } from "./plugins";
import { rules } from "./rules";
import { search } from "./search";
import { skills } from "./skills";
import { stream } from "./stream";
import { tools } from "./tools";
import { verify } from "./verify";

const AREAS = [access, api, approval, channels, chat, connectors, digest, goals, jobs, learning, llm, misc, net, plugins, rules, search, skills, stream, tools, verify] as const;

export const ZH = {
  ...access.zh,
  ...api.zh,
  ...approval.zh,
  ...channels.zh,
  ...chat.zh,
  ...connectors.zh,
  ...digest.zh,
  ...goals.zh,
  ...jobs.zh,
  ...learning.zh,
  ...llm.zh,
  ...misc.zh,
  ...net.zh,
  ...plugins.zh,
  ...rules.zh,
  ...search.zh,
  ...skills.zh,
  ...stream.zh,
  ...tools.zh,
  ...verify.zh,
};

export const EN: Record<Key, string> = {
  ...access.en,
  ...api.en,
  ...approval.en,
  ...channels.en,
  ...chat.en,
  ...connectors.en,
  ...digest.en,
  ...goals.en,
  ...jobs.en,
  ...learning.en,
  ...llm.en,
  ...misc.en,
  ...net.en,
  ...plugins.en,
  ...rules.en,
  ...search.en,
  ...skills.en,
  ...stream.en,
  ...tools.en,
  ...verify.en,
};

export type Key = keyof typeof ZH;

/** Number of keys the areas declare; equals the size of `ZH` unless two areas share a key. */
export const DECLARED_KEYS = AREAS.reduce((sum, area) => sum + Object.keys(area.zh).length, 0);
