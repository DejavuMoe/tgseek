import { messages } from "../define";

/** Channel instances and the native tools of channel drivers. */
export const channels = messages(
  {
    "channels.error.invalidId": "通道实例编号只能包含小写字母、数字和连字符。",
    "channels.error.noDriver": "没有已启用的通道插件支持这个平台。",
    "channels.error.exists": "这个通道实例编号已被使用。",
    "channels.error.limit": "通道实例数量已达上限 {max} 个。",
    "channels.error.disabled": "请先启用这个通道实例。",
    "channels.error.notFound": "找不到这个通道实例。",
    "channels.tool.noStorage": "工具 {name} 无法使用插件存储或网络。",
    "channels.tool.unavailable": "工具 {name} 在这个会话的通道里不可用。",
    "channels.tool.invalidArgs": "参数校验失败：{issues}",
  },
  {
    "channels.error.invalidId": "A channel instance ID may contain only lowercase letters, digits and hyphens.",
    "channels.error.noDriver": "No enabled channel plugin supports this platform.",
    "channels.error.exists": "This channel instance ID is already in use.",
    "channels.error.limit": "The limit of {max} channel instances has been reached.",
    "channels.error.disabled": "Enable this channel instance first.",
    "channels.error.notFound": "Channel instance not found.",
    "channels.tool.noStorage": "The tool {name} cannot use plugin storage or the network.",
    "channels.tool.unavailable": "The tool {name} is not available on the channel of this conversation.",
    "channels.tool.invalidArgs": "Invalid arguments: {issues}",
  },
);
