/**
 * The media part of the runtime settings (v0.6.25): how a video reaches a model on OpenAI Responses, how many
 * generation jobs run at once, and how many of each kind one person may start per local day. Nothing here reads
 * the page or the dictionary, so the tests import it as it is.
 */
import type { RuntimeSettingsValues, VideoReadMode } from "../../lib/types";

export interface MediaSettings {
  openaiVideoReadMode: VideoReadMode;
  mediaConcurrency: number;
  mediaDailyLimitImage: number; mediaDailyLimitMusic: number; mediaDailyLimitVideo: number;
}
export type MediaNumberKey = Exclude<keyof MediaSettings, "openaiVideoReadMode">;

/** The modes in the order the form offers them, each with the dictionary keys of its name and what it does. */
export const VIDEO_READ_MODES = [
  { value: "auto", label: "media.video.auto", hint: "media.video.autoHint" },
  { value: "server", label: "media.video.server", hint: "media.video.serverHint" },
  { value: "client", label: "media.video.client", hint: "media.video.clientHint" },
  { value: "off", label: "media.video.off", hint: "media.video.offHint" },
] as const satisfies ReadonlyArray<{ value: VideoReadMode; label: string; hint: string }>;

/** Same bounds as `mediaConcurrency` and `mediaDailyLimit*` in src/settings.ts. A daily limit of 0 is "no limit". */
export const MEDIA_BOUNDS = {
  mediaConcurrency: { min: 1, max: 8 },
  mediaDailyLimitImage: { min: 0, max: 1000 },
  mediaDailyLimitMusic: { min: 0, max: 100 },
  mediaDailyLimitVideo: { min: 0, max: 100 },
} as const satisfies Record<MediaNumberKey, { min: number; max: number }>;
/** The daily limits in the order the form shows them, each with the dictionary key of its name. */
export const MEDIA_DAILY_LIMITS = [
  { key: "mediaDailyLimitImage", label: "media.limit.image" },
  { key: "mediaDailyLimitMusic", label: "media.limit.music" },
  { key: "mediaDailyLimitVideo", label: "media.limit.video" },
] as const satisfies ReadonlyArray<{ key: MediaNumberKey; label: string }>;

/** What the settings answer says about media; the defaults of src/settings.ts stand in for a value it leaves out. */
export function mediaSettingsOf(values: Partial<RuntimeSettingsValues>): MediaSettings {
  return {
    openaiVideoReadMode: values.openaiVideoReadMode ?? "auto",
    mediaConcurrency: values.mediaConcurrency ?? 2,
    mediaDailyLimitImage: values.mediaDailyLimitImage ?? 20,
    mediaDailyLimitMusic: values.mediaDailyLimitMusic ?? 2,
    mediaDailyLimitVideo: values.mediaDailyLimitVideo ?? 2,
  };
}

/** A whole number inside the setting's bounds; a cleared number input (null) is not one. */
export function mediaNumberOk(key: MediaNumberKey, value: unknown): value is number {
  const { min, max } = MEDIA_BOUNDS[key];
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/** Only what changed goes back, so a value changed elsewhere meanwhile is not written over. */
export function mediaPatch(current: MediaSettings, mode: VideoReadMode, numbers: Record<MediaNumberKey, number | null>): Partial<MediaSettings> {
  const patch: Partial<MediaSettings> = {};
  if (mode !== current.openaiVideoReadMode) patch.openaiVideoReadMode = mode;
  for (const key of Object.keys(MEDIA_BOUNDS) as MediaNumberKey[]) {
    const value = numbers[key];
    if (value !== null && value !== current[key]) patch[key] = value;
  }
  return patch;
}
