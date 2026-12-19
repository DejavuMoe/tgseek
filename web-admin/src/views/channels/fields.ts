import { t } from "../../lib/i18n.svelte";

/**
 * Names for the settings fields the common channel drivers share (connection mode, addresses, application ids, the
 * credentials they bind), in the console's language. A driver's schema is written once, in one language: a field
 * listed here reads the same on every driver; any other field keeps its schema title, else its key. Every key is a
 * literal, so the i18n check sees each one.
 */
export function channelFieldLabel(key: string): string | null {
  switch (key) {
    case "mode": return t("chan.field.mode");
    case "url": return t("chan.field.url");
    case "wsUrl": return t("chan.field.wsUrl");
    case "httpApiUrl": return t("chan.field.httpApiUrl");
    case "apiBase": return t("chan.field.apiBase");
    case "cdnBase": return t("chan.field.cdnBase");
    case "publicUrl": return t("chan.field.publicUrl");
    case "domain": return t("chan.field.domain");
    case "selfId": return t("chan.field.selfId");
    case "botId": return t("chan.field.botId");
    case "botType": return t("chan.field.botType");
    case "appId": return t("chan.field.appId");
    case "agentId": return t("chan.field.agentId");
    case "corpId": return t("chan.field.corpId");
    case "publicKey": return t("chan.field.publicKey");
    case "pollTimeoutSec": return t("chan.field.pollTimeoutSec");
    case "dropPendingUpdates": return t("chan.field.dropPendingUpdates");
    case "streaming": return t("chan.field.streaming");
    case "segmentDelayMs": return t("chan.field.segmentDelayMs");
    case "verifyMuteMode": return t("chan.field.verifyMuteMode");
    case "memberIntent": return t("chan.field.memberIntent");
    case "messageContentIntent": return t("chan.field.messageContentIntent");
    case "draftStopButton": return t("chan.field.draftStopButton");
    case "draftKeepOnStop": return t("chan.field.draftKeepOnStop");
    case "unpinChannelPosts": return t("chan.field.unpinChannelPosts");
    case "tokenSecret": return t("chan.field.tokenSecret");
    case "botTokenSecret": return t("chan.field.botTokenSecret");
    case "appTokenSecret": return t("chan.field.appTokenSecret");
    case "appSecretSecret": return t("chan.field.appSecretSecret");
    case "signingSecret": return t("chan.field.signingSecret");
    case "signatureSecret": return t("chan.field.signatureSecret");
    case "webhookSecret": return t("chan.field.webhookSecret");
    case "accessTokenSecret": return t("chan.field.accessTokenSecret");
    case "encryptKeySecret": return t("chan.field.encryptKeySecret");
    case "verificationTokenSecret": return t("chan.field.verificationTokenSecret");
    case "botSecretSecret": return t("chan.field.botSecretSecret");
    case "callbackTokenSecret": return t("chan.field.callbackTokenSecret");
    case "corpSecretSecret": return t("chan.field.corpSecretSecret");
    case "encodingAesKeySecret": return t("chan.field.encodingAesKeySecret");
    default: return null;
  }
}
