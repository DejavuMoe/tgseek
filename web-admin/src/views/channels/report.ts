/** How a start, restart or save of a channel instance ended, as the operator sees it. */
import { t } from "../../lib/i18n.svelte";
import type { ChannelInstance } from "../../lib/types";
import { toast } from "../../lib/ui.svelte";
import { channelError } from "../labels";

/**
 * The service answers a start with the instance's new state, also when it could not come up (the error is
 * recorded on the instance), so the outcome is read from that state instead of from the HTTP status.
 */
export function reportStart(channel: ChannelInstance, success: string): void {
  if (channel.state === "error") toast(t("chan.startFailed", { name: channel.name, error: channelError(channel) || t("chan.state.error") }), "danger");
  else if (channel.state === "unavailable") toast(t("chan.driverMissing"), "danger");
  else if (channel.state === "awaiting_qr") toast(t("chan.awaitingQrToast", { name: channel.name }), "info");
  else toast(success);
}
