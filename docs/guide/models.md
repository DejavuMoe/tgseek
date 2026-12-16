# Models, costs and daily budgets

English | [简体中文](../zh-CN/guide/models.md)

## Choose the model that answers

1. Open **Models** and add a provider. Check the model list, test the connection and assign a model to `chat`. Keep this first test small. A probe can cost money.
2. Check the model's tools, streaming, image, PDF, reasoning and structured output support. Manually saved settings take priority over the provider listing and the built-in catalog. Correct the prices too. Enter USD per **million** input, output and cached input tokens; a speech model can instead have a price per **million characters** read aloud. Each model also has a **Kind**: chat, embedding, speech to text, text to speech or image. It is read from the model's name (a name such as `tts-1`, `whisper-1` or `text-embedding-3-small` says what it is); set it yourself when the name says nothing.
3. To use a different model in one group, open that conversation's settings or ask as a paired owner in that group. For example, “Use the research model for this conversation.” Clear the choice to follow `chat` again. The slot still sets the output limit, temperature and backups.
4. As a paired owner you can also choose the model from your own direct chat. Send `/model` to see the model that chat answers with and a numbered list: the `chat` model, its backups and the `agent` and `fast` models of enabled providers. Send `/model 2` or `/model <provider>/<model>` to pick one of them, and `/model default` to follow `chat` again. Only models from that list can be chosen, nothing is probed, and budgets and the slot's settings apply as before.
   Send `/think` to see the reasoning effort that chat asks for, `/think off`, `/think low`, `/think medium` or `/think high` to set it, and `/think default` to follow the `chat` slot's setting again. The choice applies to that chat's answers only, whichever model answers them, and reaches only a model that takes a reasoning effort; a higher effort can use more tokens, which count against the same budgets.
5. Choose a reasoning effort only if the model supports it. Optional `fast` and `agent` slots serve short tasks and longer work. Audio input, speech output, images and embeddings each have their own slot. The speech slot has a **Voice** field: leave it blank for `alloy`, or enter a name your speech service knows (an Edge speech service wants one such as `zh-CN-XiaoxiaoNeural`). A slot offers only models of its kind and refuses another (a chat model on the image slot, a speech model as the chat model); a model whose kind nobody knows is offered everywhere until you set it. A Gemini provider transcribes with its chat models, so they are offered for speech to text too. A slot that already holds a model of another kind is marked **Wrong kind** under **Models**; it keeps working, and its other settings can still be changed. You may paste a provider's full endpoint address (`…/v1/audio/speech`); tgseek uses its base, and the provider and model forms offer to cut the endpoint off.

## Plan for an outage

Add up to five backups to a slot, in order. A provider can have several keys. On HTTP 401 or 429 tgseek rests that key and tries the next one before switching models. A model that fails rests as long as the provider says (for example "resets in 2h 18m"), or 10 minutes when it does not say; backups rest the same way. Cooldowns survive a restart. A response already streaming to the reader cannot safely be replayed. When editing a provider, keep the masked rows you still need. Reload if a saved key has changed in another window. Before rotating or removing a key embedded in a URL, clear it from both the provider address and any model overrides.

Only choose backups you trust with the same conversation data. Check their prices and formats. A model that cannot read a PDF or photo does not get the unsupported part. Embeddings are tied to the model that generated them. After a failure, the next lookup can use a backup, but semantic matches may be sparse until it indexes the material. Text search remains available.

## Read the bill

Look at the **Dashboard** for the time range, model, conversation, purpose and cached input. For example, 10,000 fresh input tokens at $2 per million and 1,000 output tokens at $8 per million cost about **$0.028**. Cached input can have its own rate. Anthropic input totals include both cache reads and writes.

The days of the usage chart and of "today" are the service's local days (its time zone, `TZ`), the same days the daily budgets count. Every call carries what it was for; **Not recorded (older calls)** holds only calls from before purposes were kept. When calls fail, **Why calls failed** lists each model and purpose with how many of its calls failed, the reasons (timeout, rate limit, refused for its content, too long for the model, bad request, key or credit, model not found, provider error, network, budget used up and a few more) and the last one. Only the reason is kept, never the provider's own message, which may contain a key or part of a prompt. Spending of the global scope and of a person's profile is shown under those names, not as conversations.

The amount is an estimate. A missing price or missing usage is unknown. It does not establish that a call was free. Compare the estimate with the provider's bill, especially for media billed by image, second or character.

## Limit a busy group

In **System → General**, set daily limits in tokens, USD or both. Zero disables that limit. The day starts at midnight in the service time zone.

- A global limit covers the service. A conversation limit covers one chat. A member limit follows one person across conversations on the same channel instance.
- The first applicable limit reached blocks further calls. A member gets a localized notice, owners are notified and affected autonomous work is skipped. Owners' own live requests are exempt by default. Turn off the exemption for an all-user limit.
- For a trial, set a member token allowance and test with an ordinary account. Verify another member can still talk, then restore the intended allowance.

Set a token limit even when you have a dollar budget. Models without prices still consume reported tokens. Calls already in progress can finish after a threshold is reached. Use the provider's own spending controls for a hard billing limit.

Speech and the knowledge base count too. A speech service reports no usage, so tgseek counts the text it read aloud as input tokens (an estimate of the text, not of the audio), for the person it was read to; a cost in dollars is recorded when the speech model has a price per million characters (the characters it read times that price), or else when it has both token prices set under **Models**. Converting a PDF that a member imports, and indexing what a member has just written or imported, count against that member and their conversation. With the owner exemption on, an owner's own request in a chat is not counted against the owner as a person; indexing what they wrote still counts against the conversation and the installation. Re-indexing later (after you change the embedding model or edit a document in the console) counts against the conversation only. When a budget is used up the document stays readable and searchable by its words, and is indexed for search by meaning once the budget allows.
