import { messages } from "../define";

/** The status line of a streamed reply: what the assistant is doing while a tool runs. */
export const stream = messages(
  {
    "stream.activity.search": "🔍 正在联网搜索…",
    "stream.activity.read": "📄 正在读取网页…",
    "stream.activity.memory": "🧠 正在查找记忆…",
    "stream.activity.kb": "📚 正在查阅知识库…",
    "stream.activity.code": "⚙️ 正在运行代码…",
    "stream.activity.media": "🎨 正在生成内容…",
    "stream.activity.work": "⏳ 正在处理…",
  },
  {
    "stream.activity.search": "🔍 Searching the web…",
    "stream.activity.read": "📄 Reading a page…",
    "stream.activity.memory": "🧠 Looking through memory…",
    "stream.activity.kb": "📚 Checking the knowledge base…",
    "stream.activity.code": "⚙️ Running code…",
    "stream.activity.media": "🎨 Generating media…",
    "stream.activity.work": "⏳ Working…",
  },
);
