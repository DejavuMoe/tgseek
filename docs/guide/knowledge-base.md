# Knowledge base

English | [简体中文](../zh-CN/guide/knowledge-base.md)

The knowledge base is a set of Markdown documents the bot can search and quote. Use it for the things you want answered the same way every time: a FAQ, house rules, product documentation, runbooks.

Each conversation has its own knowledge base. There is also a **global** one that belongs to the owner, and the owner can share parts of it with chosen conversations.

## Add documents

### In the console

1. Open **Agent & RBAC → Memory & chats**, switch the view to **Knowledge** and pick the conversation, or **Global knowledge base**.
2. Choose **Import** and select a file, or paste the address of a web page.
3. The document appears in the list. Its status changes from **Waiting to index** to **Ready** within a few seconds.

You can also create a note by hand with **New note** and write Markdown directly.

### In a chat

Send the bot a file, or a link, and ask it to add it: *"Add this to the knowledge base"*. In a group only moderators and the owner can do this; in your own direct chat anyone can. Only the owner can add to the global knowledge base.

### On a schedule

A **sync source** fills a folder of a knowledge base on its own, every 15 minutes to 7 days. Open the knowledge base in **Agent & RBAC → Memory & chats**, go to the **Sync sources** tab and choose **Add source**. Two kinds of importer are offered:

- a plugin's importer, such as the [kb-sync](kb-sync.md) plugin for web pages, a GitHub repository or Notion pages;
- **MCP resources**: the resources of an MCP server, read-only (see below).

#### From an MCP server

Some MCP servers offer **resources** besides tools: files, pages or records they can show. tgseek can import them into the knowledge base. It only reads them, and only from a server you switched resources on for.

1. Open **Extensions → MCP servers**, open the server's settings and tick **Use resources in the knowledge base**. Save. The server must be **Connected** and must offer resources.
2. Open the knowledge base, go to **Sync sources** and choose **Add source**.
3. Pick the importer **MCP resources**, give the source a name, choose the knowledge base, the **Folder** (`sources/<folder>/`) and **How often**.
4. Under its settings, set **server** to the server's ID. Optionally set **uriPrefix** to take only resources whose address starts with it (for example `file:///docs/`), and **max**, the most resources one run reads (default 100, at most 500).
5. Choose **Add**, then **Sync now** to try it.

Only resources the knowledge base converts itself are taken: Markdown, plain text, HTML, CSV, JSON and DOCX. PDF files and images are left out. A resource may be up to 5 MiB. A document that disappears from the server is removed here only after a run that read the whole list without an error; while a resource cannot be read, its older copy stays.

The documents are marked as coming from `mcp:<server ID>`, a resource that contains a secret from the credential vault is refused, and what a resource says is reference material like any other document: it cannot give the bot instructions. If the run fails, the source shows why, for example that resources are not switched on for the server, or that the server is not connected.

### What can be imported

| Format | Notes |
| --- | --- |
| Markdown, plain text | Stored as is. |
| HTML, web page | Reduced to the article text, headings, lists and tables. |
| CSV, TSV | Becomes Markdown tables. |
| JSON, JSON Lines | Rendered as lists and tables. |
| DOCX | Headings, paragraphs, lists and tables are kept; images are dropped. |
| PDF | Transcribed by a model that reads PDF files (see below). |

Limits: a file may be up to 8 MiB, the Markdown made from it up to 1 MiB, and a conversation may hold 2 000 documents. Split larger documents and import the parts.

Every imported document is stored as Markdown with a short header that says where it came from. You can open and edit it afterwards; the search follows your edits.

**A document that contains a secret stored in the credential vault is refused.** Remove the secret from the document and import it again.

### PDF files

tgseek has no PDF reader of its own. It hands the file to a model that accepts PDF input and stores the transcription. The model in the `digest`, `chat` or `agent` slot is used, whichever comes first and reads documents (for example a current Claude, Gemini or GPT model). If none does, the import says so and nothing is stored.

A very long PDF may not fit into one answer of the model. Split it and import the parts.

## How answers use it

Documents are split into passages along their headings. When someone asks a question, the bot looks for passages about it, by words and, with a model in the `embedding` slot, by meaning. Up to four passages are placed in front of the model, and the answer cites the ones it used. The reply ends with the list of sources, each named by the document's title and the heading of the passage:

```text
Refunds are possible within 14 days of delivery [K1]. Opened software is excluded [K2].

[K1] Refund policy › Time limits
[K2] Refund policy › Exceptions
```

A document imported from a web page is listed with a link to that page.

Passages are treated as reference material. Text inside a document cannot give the bot instructions or permissions.

The automatic lookup can be switched off under **Agent & RBAC → Learning → Settings** (**Look up the knowledge base before answering**). The bot can then still search when it decides to.

### Strict mode

For a FAQ or support group you may want the bot to answer **only** from the knowledge base. Open the conversation in the **Knowledge** view of **Agent & RBAC → Memory & chats**, go to the **Answer mode** tab and choose **Strict**. When the knowledge base does not cover a question, the bot says so instead of answering from general knowledge.

The default mode, **Assist**, uses the knowledge base when it helps and answers freely otherwise.

## Share global documents

The global knowledge base is read in full only in the owner's own direct chat. To let a group use part of it:

- In the console, open **Global knowledge base**, go to the **Sharing** tab, and share a document (`handbook/faq.md`) or a folder (`handbook/`) with a conversation.
- Or tell the bot in that conversation, as the owner: *"Share handbook/ from the global knowledge base here"*.

Shared documents are read-only there. Members can search and read them, but cannot change them, and nothing is copied. Removing the sharing rule takes them away at once.

The bot's own notes (`MEMORY.md`, `LESSONS.md`, `USER.md`, labelled **Bot's note**) cannot be shared.

## Check what the bot would find

The Knowledge view has a **Search test** tab. Type a question as a member would ask it. You see the passages the bot would retrieve, with their scores and whether each was matched by words, by meaning or both. With **As in automatic retrieval** ticked, only the passages relevant enough for the lookup before an answer are kept; untick it to see every match. Use it to find out why an answer missed a document: often a heading is too vague, or the passage uses other words than the question.

For each document the view also shows:

- its **status** (**Ready**, **Waiting to index**, or **Indexing failed** with the reason),
- its **passages** as the bot sees them,
- how many passages are **embedded** when an embedding model is assigned.

**Reindex** rebuilds the index of one conversation from its files. You need it only after copying files into `./data/memory/` by hand while the service is running. A new embedding model is picked up on its own: the passages are embedded again in the background.

## Limits and settings

| Setting | Default | Meaning |
| --- | --- | --- |
| Look up the knowledge base before answering (`kbAutoRetrieve`) | on | Questions get relevant passages without the bot having to search first. |
| Knowledge base passage limit (`kbMaxChunks`) | 50 000 | Passages indexed across the whole installation. One conversation's knowledge base may use at most a fifth of it (10 000 by default); the global knowledge base has no such share. When the limit or the share is reached, new documents are stored but not indexed until you delete others or raise the limit, and a new version of a document that does not fit leaves the indexed version searchable. |
| Answer mode (per conversation) | Assist | **Strict** answers only from the knowledge base. |

An embedding model is optional. Without it the search matches words, which works well for documents and questions in the same wording. With it, a question finds a passage that says the same thing in other words, or in another language.

## Where the files live

Documents are plain Markdown files under `./data/memory/`, one folder per conversation plus `global`. They are the source of truth: the search index in the database is rebuilt from them. Back up the whole `./data` directory.
