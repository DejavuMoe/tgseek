import { auth } from "./auth";
import { automation } from "./automation";
import { agent } from "./agent";
import { channels } from "./channels";
import { models } from "./models";
import { common } from "./common";
import { components } from "./components";
import { dashboard } from "./dashboard";
import { extensions } from "./extensions";
import { knowledge } from "./knowledge";
import { learning } from "./learning";
import { logs } from "./logs";
import { memory } from "./memory";
import { schema } from "./schema";
import { system } from "./system";
import { workbench } from "./workbench";
import { shell } from "./shell";

/** Every dictionary chunk; add a new area here and nowhere else. */
const parts = [common, shell, auth, components, logs, dashboard, schema, channels, models, agent, memory, learning, knowledge, extensions, automation, system, workbench] as const;

type Union2Intersection<U> = (U extends unknown ? (value: U) => void : never) extends (value: infer I) => void ? I : never;
type Parts = (typeof parts)[number];

export const ZH = Object.assign({}, ...parts.map((part) => part.zh)) as Union2Intersection<Parts["zh"]>;
export const EN = Object.assign({}, ...parts.map((part) => part.en)) as Record<keyof typeof ZH, string>;
export type Key = keyof typeof ZH;
