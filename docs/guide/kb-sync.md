# Knowledge sync (`kb-sync`)

English | [简体中文](../zh-CN/guide/kb-sync.md)

The `kb-sync` plugin keeps a knowledge base in step with documents that live somewhere else: pages of a website, the documentation folder of a GitHub repository, or pages in Notion. You say where the documents are and how often to look; the plugin fetches them, and tgseek converts, indexes and cites them like any document you upload. This page explains how to set up each kind of source, what a sync does, and what to check when one fails.

It needs tgseek `0.6.4` or newer. For the knowledge base itself, see [Knowledge base](knowledge-base.md); for plugins in general, see [Plugins](plugins.md).

## How it works

A **sync source** is one place to pull documents from, plus where they go and how often:

- the **knowledge base** they go to: the global one, or one conversation's own;
- a **folder** inside it: the documents of a source are stored under `sources/<folder>/`;
- a **schedule**, from every 15 minutes to once a week (every 6 hours unless you choose otherwise).

Each run fetches what is new or changed and leaves the rest alone. A document that disappeared from the source is removed from the knowledge base, but only after a run that read the whole source. A run that was cut short (a page that could not be read, a limit reached, a rate limit) changes and adds documents and removes nothing, so a bad day at the source never empties your knowledge base.

A run takes at most 500 documents and 10 minutes. You can have up to 50 sources.

Documents from a source are read by the same rules as every other document: a conversation reads its own knowledge base and the global documents you shared with it. Text in a synced document is reference material for the bot, never an instruction.

## Install and switch on

1. Open **Extensions → Marketplace**, find **Knowledge Sync** and choose **Install**.
2. Read the review. The plugin asks for the network (any host, because you choose the sites), for two kinds of secret (`github_token`, `notion_token`) and for permission to provide knowledge-base documents. Its risk tier is **elevated** because it can use secrets.
3. Approve, then switch the plugin on under **Installed**.

The plugin has no settings of its own. Everything is set per source.

## Add a source

Open **Agent & RBAC → Memory & chats**, switch the view to **Knowledge**, pick the knowledge base and open the **Sync sources** tab. Choose **Add source**, pick the kind (**Web pages**, **GitHub repository** or **Notion pages**), give it a name and a folder, and fill in its settings. The form shows each setting under the name used in the tables below. **Sync now** runs it at once; the row then shows how many documents were added, updated, left unchanged, removed and skipped.

### Web pages

Use this for a documentation site, a help centre or a handful of pages.

| Setting | What to enter |
| --- | --- |
| `pages` | Addresses of single pages, up to 100. |
| `sitemap` | The address of a `sitemap.xml`. A sitemap that lists other sitemaps is followed one level deep (up to 50 of them). Compressed sitemaps (`.xml.gz`) are not read. |
| `pathPrefix` | Optional. Only sitemap entries under this path are taken, for example `/docs/`. It does not filter the pages you listed yourself. |
| `maxPages` | How many pages a run may take: 100 unless you change it, at most 500. |

Enter pages, a sitemap, or both.

- The plugin reads only the hosts of the addresses you entered. A sitemap entry or a redirect that leads to another host is skipped.
- Only HTML pages are taken. A page larger than 2 MiB is skipped; if the knowledge base already has it, that copy stays.
- A page that answers "not found" or "gone" counts as removed. Any other failure leaves the run incomplete, so nothing is removed that time.
- The plugin remembers what the server said about each page (`ETag`, `Last-Modified`) and asks only for pages that changed, so a regular sync of an unchanged site is cheap.

Pages that need a sign-in cannot be synced.

### GitHub repository

Use this for Markdown documentation kept in a repository.

| Setting | What to enter |
| --- | --- |
| `repo` | `owner/name`. |
| `ref` | Optional: a branch, tag or commit. Empty means the default branch. |
| `path` | The folder to take, `docs` unless you change it. Leave it empty for the whole repository. |
| `extensions` | Which files to take: `.md`, `.mdx` and `.txt` unless you change it (up to 10 types). |
| `maxFiles` | How many files a run may take: 200 unless you change it, at most 500. |
| `tokenSecret` | Optional. The **name** of a vault secret; see below. |

- A public repository needs no token, but GitHub allows only a few dozen requests an hour without one. With many files or a short schedule, add a token.
- A private repository needs a token. Create a **fine-grained personal access token** with read-only access to **Contents** of that repository, and nothing else.
- Files larger than 1 MiB, binary files, symbolic links and submodules are skipped.
- Only files that changed since the last run are downloaded.

### Notion pages

Use this for a handbook or a wiki kept in Notion.

| Setting | What to enter |
| --- | --- |
| `tokenSecret` | The **name** of a vault secret that holds the integration token. Required. |
| `pages` | The pages to start from, as page links or ids, up to 20. |
| `maxDepth` | How many levels of sub-pages to follow below each start page: 2 unless you change it, from 0 (the page alone) to 5. |
| `maxPages` | How many pages a run may take: 100 unless you change it, at most 500. |

In Notion:

1. Create an **internal integration** for your workspace and give it only the **Read content** capability.
2. Open each start page, choose **Connections** in its menu and add the integration. Sub-pages are included with their parent.

What is taken: text, headings, lists, to-dos, toggles, quotes, callouts, code and tables, as Markdown. Images and attached files are left out. A database inside a page is named in the text but its rows are not imported: add the pages you need as start pages instead.

Notion allows about three requests a second, so a large workspace takes a while; a run makes at most 1 500 requests and continues next time.

## Store a token

Never paste a token into a source's settings. Store it in the vault and enter its name:

1. Open **System & Security → Credential vault** and choose **Add credential**. Choose the kind `github_token` or `notion_token`.
2. Under the consumers allowed to use it, add `plugin:kb-sync`.
3. Enter the secret's **name** in the source.

The plugin never sees the token: tgseek attaches it to the plugin's requests to that service. It does not appear in a document, an address or a log line.

## Share the documents

Documents synced into the **global** knowledge base are read in the owner's direct chat. To let a group use them, share the folder with it: open the **Sharing** tab and share `sources/<folder>/`. Documents synced into one conversation's knowledge base are read in that conversation only.

For a support or FAQ group, combine a source with **strict** answer mode so the bot answers only from what the source holds; see [Knowledge base](knowledge-base.md).

## Troubleshooting

**"Importer unavailable".** The plugin is switched off or was uninstalled. The documents stay in the knowledge base and syncing resumes when the plugin runs again.

**Every run reports documents as skipped.** Open the source: the row lists the reason for each skipped document. The usual ones are a document that is empty after conversion, one that holds a value you registered as sensitive (such an import is refused, not stored masked), and one that is too large.

**Nothing is ever removed.** Removal needs a run that read the whole source. If a page keeps failing or the limit of pages is reached every time, the run stays incomplete. Raise `maxPages`, narrow the source with a path prefix or a folder, or remove the failing address.

**GitHub answers with a rate limit.** Add a token, or sync less often.

**Notion returns nothing.** The integration is not connected to the start page. Open the page in Notion and add it under **Connections**.

**"The source did not answer in time".** A run has 10 minutes. Split a large source into several smaller ones with their own folders.

**The sync fails after you set a proxy.** The plugin's requests follow your network settings. With a proxy configured they go through it and never fall back to a direct connection; check **System & Security → Network egress**.
