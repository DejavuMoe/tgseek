/**
 * Channel contracts as the core uses them. The platform-facing types are part
 * of the plugin contract (`src/sdk/contract/channel.ts`); this file adds the
 * one thing only the core sees: a running instance in the `ChannelRegistry`.
 */
import type { ChannelPort, InboundSink } from "../sdk/contract/channel";
import type { PlatformId } from "../scope";

export * from "../sdk/contract/channel";

/** Lifecycle of one channel instance (polling, websocket gateway, webhook server, …). */
export interface ChannelAdapter {
  readonly instanceId: string;
  readonly platform: PlatformId;
  readonly port: ChannelPort;
  isRunning(): boolean;
  /** Connects and starts delivering normalized events to `sink`. */
  start(sink: InboundSink): Promise<void>;
  stop(): Promise<void>;
}
