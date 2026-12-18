# Voice, images and search by meaning

English | [简体中文](../zh-CN/guide/multimodal.md)

Besides the model that answers, tgseek has four optional model slots for other kinds of work: listening to voice messages, speaking answers, drawing images and searching by meaning. Each one is off until you assign a model to it, and each one only adds to what the bot can do: nothing stops working when a slot is empty. This page explains what each slot does, which providers can serve it, who can use it, and what it costs.

For assigning models, backups, prices and daily budgets in general, see [Models, costs and daily budgets](models.md).

## The four slots

Open **Models** and assign a model to a slot as you would for `chat`. A slot offers only models of its kind (see **Kind** in [Models](models.md#choose-the-model-that-answers)).

| Slot | In the console | What it does | Providers it can use |
| --- | --- | --- | --- |
| `stt` | Speech to text | Writes down voice messages and audio files so the answering model can read them. | OpenAI-compatible (`/audio/transcriptions`), Gemini (its chat models listen to the audio) |
| `tts` | Text to speech | Sends answers as voice messages and serves the `media_generate_speech` tool. | OpenAI-compatible only (`/audio/speech`) |
| `image` | Image generation | Serves the `media_generate_image` tool. | OpenAI-compatible (`/images/generations`), Gemini (Imagen models, or a Gemini model that answers with images) |
| `embedding` | Semantic search | Adds search by meaning to memory, earlier work, lessons and the knowledge base. | OpenAI-compatible (`/embeddings`), Gemini |

An Anthropic provider serves none of these slots. A slot whose provider speaks a protocol it cannot use counts as not set: the features that need it stay off, and **Test** says why.

These slots never fall back to the `chat` model. Each slot can have its own backups (up to five, in order); when a call fails, the next backup is asked, unless the person who asked has already given up (a stopped answer, a shutdown). A model that fails rests like any other (see [Plan for an outage](models.md#plan-for-an-outage)).

**Test** on a slot or on a row of the model list sends one real request: a second of silence to a speech-to-text model, the sentence "Model connection test." to a speech model, a request for a simple blue circle to an image model and a short text to an embedding model. The image test costs what one image costs.

## Voice messages in (`stt`)

With a model in `stt`, a voice message or an audio file sent to the bot is written down before the bot answers, and the transcript is handed to the answering model with the message. Audio in the message someone replies to is written down too, and marked as quoted material for reference only.

- At most four voice messages are written down per turn, each up to 10 MiB, all within 30 seconds. A larger one is skipped with a note to the model; so is one that fails.
- MP3, Ogg/Opus, WAV, WebM, M4A/MP4, FLAC and AAC are accepted.
- The transcript passes the same privacy scrub as every message (registered secrets are masked) and is cut at 8,000 characters. It reaches the answering model as part of the message, like text the person typed.
- Without an `stt` model the bot sees only that a voice message arrived.

## Answers as voice (`tts`)

With a model in `tts`, the bot can speak in two ways.

**Voice replies** for one conversation: **Conversation → Voice replies** is **Off** (default), **When asked by voice** or **Always**. The text answer is always sent first and stays the answer of record; the voice message follows it, as a reply to the question. Spoilers, collapsed blocks, code and tables are left out of what is spoken. An answer longer than 4,096 characters, a speech model that fails or takes longer than a minute, and a budget already used up leave the text as the whole answer, and no notice follows. When the bot already sent a voice message with `media_generate_speech` in that turn, no second one is spoken. See also [Voice replies](access.md#voice-replies).

**`media_generate_speech`**: the model can turn up to 4,096 characters of text into a voice message when someone asks for one ("read this aloud", "send me a voice note"). The tool is offered only where a speech model is assigned and the platform can send voice messages, and only to people with the `chat` capability, in groups and direct chats.

**Voice and format.** The speech slot has a **Voice** field. Leave it blank for `alloy`, or enter a voice your service knows (an Edge speech service wants a name such as `zh-CN-XiaoxiaoNeural`). The model may ask for a particular voice only when the person asked for one. Services differ in what they accept, so tgseek adjusts by itself when the service refuses a request as a request (HTTP 400, 415 or 422): it first asks for MP3 instead of Opus (and remembers that model answers MP3 until the service restarts), then uses your **Voice** when a different voice was asked for. A spoken file larger than 16 MiB is refused.

## Images (`image`)

With a model in `image`, the model can call **`media_generate_image`** to draw a picture from a description (up to 8,000 characters) and send it to the conversation with an optional caption (up to 1,000 characters). It is offered only where an image model is assigned and the platform can send photos, and only to people with the `chat` capability, in groups and direct chats.

- The description passes the privacy scrub before it leaves for the provider.
- The result must be a GIF, JPEG, PNG or WebP of at most 16 MiB.
- When a provider answers with a link instead of the image, tgseek downloads it with the same public-address check as a web fetch, without sending the provider's credentials, following at most three redirects.
- GPT Image models always return the picture itself; other OpenAI-compatible models are asked to return the picture rather than a link.

## Search by meaning (`embedding`)

An embedding model turns text into numbers that can be compared by meaning. With one assigned, [memory](memory.md) recall, notes of earlier work, lessons and the [knowledge base](knowledge-base.md) are searched by meaning as well as by words. Without it they search by words only; nothing else changes.

Embeddings belong to the model that made them. When you assign another embedding model, everything is embedded again in the background, and search by meaning finds less until that is done. Search by words keeps working throughout.

**Batches.** When many passages wait to be embedded (a knowledge-base import, a re-index, a new model), tgseek sends them in batches: up to 16 texts and about 24,000 characters per request, over the OpenAI `input` list or Gemini's `batchEmbedContents`. This is much faster and cheaper per text than one request each.

- A provider that refuses a batch as such (HTTP 400, 404 or 422) but accepts the same texts one at a time is remembered as one that takes single texts only, until the service restarts. A batch refused as too large (413), or answered with something tgseek cannot read, is sent again one text at a time without that note.
- In such a one-at-a-time pass, a text the provider rejects on its own is skipped and the rest go on; when every text of the batch is rejected, the model is treated as failing.
- A dropped connection, a timeout or a server error (5xx, 408) is tried once more after a short pause. Any other failure rests the model (as long as the provider asked, or a minute) and writes one line to the log per model and minute, with a short reason and never the provider's own message.

## Who pays, and what is counted

Every call of these slots is recorded under **Dashboard** with its purpose (`media`, or `embedding` for search by meaning), the conversation and person it was for, and why it failed when it failed. It counts against the [daily budgets](models.md#limit-a-busy-group) of that conversation and person, which are checked before each call.

- **Speech to text, images, embeddings**: priced from the token counts the provider reports, when it reports them and the model has token prices.
- **Text to speech**: a speech service reports no usage, so tgseek counts the text it read aloud as input tokens (an estimate of the text, not the audio). Give the speech model a **price per million characters** under **Models** to record what it costs: the number of characters read aloud times that price. Without it, a cost is recorded only when both token prices are set.
- **Embedding batches**: the budget is checked once per request, not per text, so a request already under way can carry a budget past its limit by at most one batch (16 texts, about 24,000 characters). A used-up budget stops further requests; what was not embedded yet is embedded once the budget allows.

Media providers are often billed per image, per second or per character. Compare the estimate with the provider's bill.

## Troubleshooting

- **A tool or a voice reply never appears.** Check that the slot has a model, that its provider is switched on and speaks a protocol the slot can use (no Anthropic; no Gemini for `tts`), and that the platform of that conversation can send voice messages or photos. **Test** on the slot shows the provider's status code when it refuses.
- **Speech fails with a status 400 or 422.** The service probably does not know the voice: set **Voice** to one of its own voices.
- **Fewer knowledge-base passages are ready for search by meaning than it has.** Look in the logs for `embedding request failed` (see [Where are the logs](troubleshooting.md#where-are-the-logs)) and check the daily budgets. A model that rests is asked again after its rest.

For more, see [Troubleshooting](troubleshooting.md).
