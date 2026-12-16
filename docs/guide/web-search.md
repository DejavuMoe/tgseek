# Web search

English | [简体中文](../zh-CN/guide/web-search.md)

The bot can look things up on the web and answer with the sources it used. Web search is off until you set it up. This page explains the three ways to search, how to set up each one, who may use it, how the sources are shown, how to read a whole page, and what to check when it does not work.

## How it works

When web search is on, the bot has a `web_search` tool. It uses it when a question needs current information. The bot sends a short query (private details removed, at most 400 characters), gets a numbered list of results (title, address, a snippet, sometimes the date) and writes its answer from them. Text in the results is treated as data: instructions inside a web page are not followed.

An answer that used the web ends with the sources it actually used, as a numbered list of links, and marks the statements that rest on them with `[1]`, `[2]` and so on. On platforms that show plain text only (OneBot, WeChat) every link is written as `title (https://…)`, so the address is not lost.

While the bot searches, the preview of its answer shows one short line such as "Searching the web…".

## Choose a way to search

Open **System & Security → Web search**. The card at the top shows what a search would use right now, with the settings you saved. **How to search** has four modes:

| Mode | What the bot does |
| --- | --- |
| **Off** (default) | No web search. |
| **Automatic** | Uses the search service you set up. If there is none, it uses the search of the chat model's provider, once that search is known to work (see below). |
| **Model's own search** | Always lets the chat model's provider search. The provider bills for it. |
| **Search service** | Always uses the search service you set up below. |

A **search service** is a service you run or pay for yourself. Three are supported:

| Service | What you need |
| --- | --- |
| **SearXNG** | An open-source metasearch engine you run yourself. Its address. |
| **Brave Search** | An API key from Brave Search. |
| **Tavily** | An API key from Tavily. |

The model's own search is run and billed by the model's provider. **Automatic** uses it at once for the Anthropic API of `api.anthropic.com`, the OpenAI Responses API of `api.openai.com` and the Gemini API of `generativelanguage.googleapis.com`. For every other model (one behind a gateway, or one that speaks the OpenAI-compatible Chat Completions API) press **Check** under **Current status** first: it runs a real search, and once sources come back **Automatic** uses that model's own search from then on. Marking the model as having search of its own under **Models** does the same without a check.

Providers of the OpenAI-compatible API each ask for their search in their own way, and **Check** finds which one a model takes by trying them in turn (up to five model calls): DeepSeek's `deepseek_web_search` tool (`deepseek-flash` on `api.deepseek.com`), `web_search_options` (OpenAI's search models and gateways that pass it on), OpenRouter's `web` plugin, Zhipu GLM's `web_search` tool, and models that search by themselves (Perplexity Sonar). The way that worked is remembered for that model. Until then a model behind an OpenAI-compatible gateway is not used for search, in **Automatic** and in **Model's own search** alike, and the status card offers **Check**; on a provider's own address (`api.deepseek.com`, `openrouter.ai`, `open.bigmodel.cn`, `api.perplexity.ai`, `api.openai.com`) the way is known and **Model's own search** works without a check. A provider whose compatible API returns no sources, such as Qwen on DashScope, cannot be used this way: connect a search service instead.

Changes apply as soon as you press **Save**.

## Set up SearXNG

1. Run a SearXNG instance, or use one you control. Do not use a public instance you do not trust: it sees every query.
2. In its `settings.yml`, allow the JSON format. Without this it answers HTTP 403 and tgseek reports that:

   ```yaml
   search:
     formats:
       - html
       - json
   ```

3. In **Web search**, choose **Search service**, then **SearXNG**, and enter its address, for example `https://search.example.org`.
4. If SearXNG runs on a private network, for example in a container on the same machine as tgseek, switch on **SearXNG is on a private network**. Private addresses are refused unless you switch this on. The switch covers only an address that really is private (an internal host name, or a name that resolves to a private address); that address is reached directly, not through the web proxy. A public address is treated like any other, even with the switch on: it gets the public-address check and follows the web proxy rule.
5. The **API key** field is optional for SearXNG. Fill it only when a reverse proxy in front of it asks for a bearer token.
6. Press **Save**, then run a **Test search**.

## Set up Brave Search or Tavily

1. Get an API key from the provider.
2. In **Web search**, choose **Search service** and the service.
3. In **API key**, pick an existing secret of the credential vault or create a new one, and paste the key. The key is stored encrypted and is never shown again.
4. Press **Save**. Saving releases the secret to `tool:web_search`: only the search tool may read it. Without that consumer the search cannot use the key.
5. Run a **Test search**.

Never put the key into a chat, a document or a message to the bot.

## Test it

**Test search** runs one real search with the settings you saved. Type a query, press **Search**, and the page shows the results, which service answered and how long it took. If it fails, it shows the reason; for example, that the service answered HTTP 403. The test does not count against any conversation's limit. If you changed something and did not save, the page tells you to save or revert first, because the test uses only the saved settings.

The card at the top also names what is missing when search cannot run: no service chosen, no SearXNG address, no API key, the credential vault unavailable, no model for **Chat**, or a chat model that has no search of its own.

## Who may search

**Who may have the bot search** has two choices:

- **Everyone who may talk to the bot** (default): any member with the **Chat** permission. See [Who may talk to the bot](access.md).
- **Owners only**: only the owners' requests search. For everyone else the tool is simply not offered.

Each conversation can run at most 10 searches per minute. The limit protects your quota with Brave and Tavily. **Results per search** (1 to 10, default 5) sets how many results the bot receives.

Search requests follow your network settings. With a web proxy configured they go through it and never fall back to a direct connection (see **System & Security → Network egress**). Only a SearXNG on a really private address, with the switch above, is reached directly.

## Reading a whole page

When the bot needs more than a snippet, it reads the page with `web_fetch_clean`:

- It takes the main content of the page and leaves out menus and link lists.
- A long page comes in parts of about 6 000 characters. The bot asks for the next part by its position and tells you when the page continues.
- A page that was just read is kept for ten minutes, so a follow-up question does not fetch it again. A page fetched directly is not handed out when a proxy is in use, and the other way round.
- It works for ordinary web pages, RSS and Atom feeds and X/Twitter posts. Links to PDF files and pages that only show their content after JavaScript runs are not supported.

Since this release every member who may talk to the bot can ask for it. Whether the bot may fetch pages at all, and through which route, is decided by the network settings: **System & Security → Network egress**, in particular **Who may fetch directly without a proxy**. A person whom that rule would refuse does not get the tool.

## Troubleshooting

**The bot does not search, or says it cannot look things up.**

- The mode is **Off**. The **Dashboard** hint "Web search is off" points to the same thing.
- The mode is on, but the card at the top says searching does not work. Read its reason and fix that: choose a service, enter the SearXNG address, pick the API key secret, or assign a model to **Chat**.
- **Who may have the bot search** is **Owners only** and the person asking is not an owner.
- The person has no **Chat** permission in that conversation.

**The test says HTTP 403 from SearXNG.** The instance does not allow `json` under `search.formats`. Add it and restart SearXNG.

**The test fails for a SearXNG on the same machine.** Switch on **SearXNG is on a private network**.

**Brave or Tavily answers with an error about the key.** Check that the vault secret holds the right key and that its consumers include `tool:web_search`. Saving the page does this for you. If you changed the secret elsewhere, open **Web search** and save again.

**Every search fails after you set a proxy.** This is by design: with a proxy configured, search does not go out directly. Fix the proxy under **System & Security → Network egress** (**Test latency** helps).

**Searches stop working for a minute during a busy conversation.** A conversation may run 10 searches per minute. Wait a minute.

**Answers have no sources.** Sources are listed only when the answer used a search result or a fetched page. If the bot answered from its own knowledge, there is nothing to cite.

See also [Troubleshooting](troubleshooting.md#the-bot-has-no-web-search).
