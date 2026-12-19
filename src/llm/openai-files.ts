import { baseHeaders, joinUrl, llmFetchOptions } from "./adapters/http";
import { MAX_IMAGES_PER_TURN, MAX_VIDEO_BYTES, videoMime } from "./media";
import { mediaNote, type AdapterRequest, type LlmContentPart, type LlmGenerateResult, type LlmVideoPart } from "./types";

async function upload(req: AdapterRequest, part: LlmVideoPart): Promise<string | undefined> {
  const { provider } = req.target;
  if (!part.base64 || part.base64.length > 4 * Math.ceil(MAX_VIDEO_BYTES / 3)) return;
  const bytes = Buffer.from(part.base64, "base64");
  if (videoMime(bytes) !== part.mimeType) return;
  const headers = baseHeaders(provider, req.sessionKey, { authorization: `Bearer ${provider.apiKey}` });
  delete headers["content-type"];
  const body = new FormData();
  body.set("purpose", "user_data");
  if (new URL(provider.baseUrl).hostname === "api.openai.com") {
    body.set("expires_after[anchor]", "created_at");
    body.set("expires_after[seconds]", "3600");
  }
  const filename = `tgseek-vid-${crypto.randomUUID()}.mp4`;
  body.set("file", new Blob([bytes], { type: part.mimeType }), filename);
  const recover = async () => {
    try {
      const response = await fetch(`${joinUrl(provider.baseUrl, "files")}?purpose=user_data&limit=20`, {
        method: "GET", headers, signal: AbortSignal.timeout(10_000), redirect: "error", ...llmFetchOptions(provider.id),
      });
      if (!response.ok) { await response.body?.cancel(); return; }
      const raw = await response.json() as { data?: unknown };
      const now = Date.now() / 1000;
      if (!Array.isArray(raw.data)) return;
      for (const item of raw.data) {
        if (!item || typeof item !== "object") continue;
        const entry = item as { id?: unknown; filename?: unknown; created_at?: unknown };
        const createdAt = typeof entry.created_at === "number" ? entry.created_at : NaN;
        const seconds = createdAt > 1e12 ? createdAt / 1000 : createdAt;
        if (entry.filename === filename && Number.isFinite(seconds) && seconds >= now - 5 * 60 && seconds <= now + 60
          && typeof entry.id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(entry.id)) {
          await removeUpload(req, entry.id);
        }
      }
    } catch {
      // Orphan recovery is best effort and must preserve the upload failure.
    }
  };
  try {
    // Keep reading the id after a turn cancellation so finally can delete a completed upload.
    const response = await fetch(joinUrl(provider.baseUrl, "files"), {
      method: "POST", headers, body, signal: AbortSignal.timeout(45_000), redirect: "error", ...llmFetchOptions(provider.id),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404 || response.status === 405 || response.status === 501) req.onFilesUnsupported?.();
      return;
    }
    const { id } = await response.json() as { id?: unknown };
    if (typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id)) return id;
    await recover();
    (req.warn ?? console.warn)("Video upload returned no usable id for cleanup");
  } catch (err) {
    await recover();
    throw err;
  }
}

async function removeUpload(req: AdapterRequest, id: string) {
  const { provider } = req.target;
  const headers = baseHeaders(provider, req.sessionKey, { authorization: `Bearer ${provider.apiKey}` });
  // Cancellation of generation must not cancel cleanup. Never log provider errors or response bodies.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await Bun.sleep(100 * attempt);
    try {
      const response = await fetch(joinUrl(provider.baseUrl, `files/${id}`), {
        method: "DELETE", headers, signal: AbortSignal.timeout(3000), redirect: "error", ...llmFetchOptions(provider.id),
      });
      if (response.status === 404 || response.status === 204) {
        await response.body?.cancel();
        return;
      }
      if (response.ok) {
        const body = await response.text();
        if (!body || JSON.parse(body)?.deleted === true) return;
      } else await response.body?.cancel();
    } catch {
      // Retry with a fresh deadline.
    }
  }
  (req.warn ?? console.warn)("Remote video cleanup failed after three attempts");
}

/** A file belongs to one keyed adapter attempt, including the entire response stream. */
export async function withOpenAiVideo(
  req: AdapterRequest,
  run: (request: AdapterRequest, fileId?: string) => Promise<Omit<LlmGenerateResult, "latencyMs">>,
): Promise<Omit<LlmGenerateResult, "latencyMs">> {
  const parts = req.messages.flatMap(m => m.role === "user" && Array.isArray(m.content) ? m.content : []);
  const video = parts.find(p => p.type === "video");
  if (!video) return run(req);
  const mode = req.openaiVideoReadMode ?? "auto";
  const enabled = req.caps?.videoIn && mode !== "off" && !req.strictLocalOnly;
  const server = enabled && mode !== "client" && req.filesEndpointSupported !== false;
  let uploaded: string | undefined;
  try {
    req.signal.throwIfAborted();
    if (server && !video.fileId) {
      try {
        uploaded = await upload(req, video);
      } catch {
        (req.warn ?? console.warn)("Video upload failed without a confirmed file id for cleanup");
      }
      req.signal.throwIfAborted();
    }
    const id = server ? video.fileId || uploaded : undefined;
    let replacement: LlmContentPart[] = [mediaNote(video)];
    if (id) replacement = [{ type: "video", mimeType: video.mimeType, fileId: id }];
    else if (enabled && video.preview) {
      let remaining = MAX_IMAGES_PER_TURN - parts.filter(p => p.type === "image").length;
      const preview = (await video.preview()).filter(p => p.type === "image" ? req.caps?.vision && remaining-- > 0 : req.caps?.audioIn);
      if (preview.length) replacement = [{ type: "text", text: "[note: only a short preview from the beginning of the video follows]" }, ...preview];
    }
    const messages = req.messages.map(m => m.role !== "user" || !Array.isArray(m.content) ? m : {
      ...m, content: m.content.flatMap(p => p === video ? replacement : p.type === "video" ? [mediaNote(p)] : [p]),
    });
    // Hosted reads reject tools requiring a client handoff.
    const drop = !!id && !!req.tools?.length && new URL(req.target.provider.baseUrl).hostname === "api.openai.com";
    const result = await run({ ...req, messages, tools: drop ? undefined : req.tools }, id);
    return drop ? { ...result, toolsDropped: true } : result;
  } finally {
    if (uploaded) await removeUpload(req, uploaded);
  }
}
