// Translate tab engine (main thread): turns a box drawn on a picture into Japanese text,
// romaji, English and a word-by-word breakdown. The heavy models run in worker.js; the
// word breakdown and dictionary run here (analyse.js). Optional: Claude with the user's
// own API key, for better English and for "explain this sentence".
import Anthropic from "../vendor/anthropic-sdk-1.11.0.js";
import { breakdown, loadAll, kanjiInfo } from "./analyse.js";
import { OCR_SIZE } from "./models.js";

let worker = null;
let nextId = 1;
const pending = new Map();
const listeners = new Set();

export const onEvent = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.event) { listeners.forEach((fn) => fn(m)); return; }
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    m.ok ? p.resolve(m) : p.reject(new Error(m.error));
  };
  worker.onerror = (e) => {
    const err = new Error("The translator stopped (" + (e.message || "out of memory?") + "). Close other apps and try again.");
    for (const p of pending.values()) p.reject(err);
    pending.clear();
    worker = null;
  };
  return worker;
}

function call(cmd, extra = {}, transfer = []) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    getWorker().postMessage({ id, cmd, ...extra }, transfer);
  });
}

export const modelStatus = () => call("status");
export const downloadModels = () => call("download", { group: "all" });
export const deleteModels = () => call("delete");
export const warmup = (mt) => call("warmup", { mt });
export const preloadDictionary = () => loadAll();
export { kanjiInfo };

/* ---------------------------------------------------------------- cropping */
// manga-ocr reads one block of text at a time and squeezes very wide pictures, so a
// wide box with several horizontal lines is read line by line (split_lines in engine.py).
function splitLines(canvas) {
  const w = canvas.width, h = canvas.height;
  if (w < 1.6 * h) return [canvas];
  const data = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  const grey = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) grey[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  const sorted = Float32Array.from(grey).sort();
  const bg = sorted[sorted.length >> 1];
  const rows = [];
  for (let y = 0; y < h; y++) {
    let ink = 0;
    for (let x = 0; x < w; x++) if (Math.abs(grey[y * w + x] - bg) > 60) ink++;
    rows.push(ink / w > 0.004);
  }
  let spans = [], start = null;
  rows.forEach((on, y) => {
    if (on && start === null) start = y;
    else if (!on && start !== null) { spans.push([start, y]); start = null; }
  });
  if (start !== null) spans.push([start, h]);
  spans = spans.filter(([a, b]) => b - a >= Math.max(6, h * 0.04));
  if (spans.length < 2) return [canvas];
  // merge spans closer than a third of a line (accents, furigana)
  const avg = spans.reduce((n, [a, b]) => n + b - a, 0) / spans.length;
  const merged = [spans[0].slice()];
  for (const [a, b] of spans.slice(1)) {
    if (a - merged[merged.length - 1][1] < avg * 0.3) merged[merged.length - 1][1] = b;
    else merged.push([a, b]);
  }
  if (merged.length < 2) return [canvas];
  const pad = Math.round(avg * 0.25);
  return merged.map(([a, b]) => {
    const y0 = Math.max(0, a - pad), y1 = Math.min(h, b + pad);
    const c = document.createElement("canvas");
    c.width = w; c.height = y1 - y0;
    c.getContext("2d").drawImage(canvas, 0, y0, w, y1 - y0, 0, 0, w, y1 - y0);
    return c;
  });
}

// Scale to the model's 224x224 input. Canvas downscaling in one step skips pixels, so
// halve in steps first (close to PIL's antialiased resize, which manga-ocr was trained with).
function to224(src) {
  let c = src;
  while (c.width > OCR_SIZE * 2 || c.height > OCR_SIZE * 2) {
    const n = document.createElement("canvas");
    n.width = Math.max(OCR_SIZE, Math.round(c.width / 2));
    n.height = Math.max(OCR_SIZE, Math.round(c.height / 2));
    const g = n.getContext("2d");
    g.imageSmoothingQuality = "high";
    g.drawImage(c, 0, 0, n.width, n.height);
    c = n;
  }
  const out = document.createElement("canvas");
  out.width = out.height = OCR_SIZE;
  const g = out.getContext("2d", { willReadFrequently: true });
  g.imageSmoothingQuality = "high";
  g.drawImage(c, 0, 0, OCR_SIZE, OCR_SIZE);
  return g.getImageData(0, 0, OCR_SIZE, OCR_SIZE).data;
}

// img: a loaded HTMLImageElement/ImageBitmap; rect in the image's own pixels.
export function cropCanvas(img, rect) {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(rect.w));
  c.height = Math.max(1, Math.round(rect.h));
  const g = c.getContext("2d");
  g.fillStyle = "#fff";
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(img, rect.x, rect.y, rect.w, rect.h, 0, 0, c.width, c.height);
  return c;
}

export async function readText(crop) {
  const parts = splitLines(crop).map(to224);
  const r = await call("ocr", { parts }, parts.map((p) => p.buffer));
  return r.text.replace(/．．．/g, "…").trim();
}

/* ---------------------------------------------------------------- Claude (optional) */
const CLAUDE_TRANSLATE = "You translate Japanese text captured from a screen (anime, manga, games, websites) into " +
  "natural English. The text came from OCR and may have small recognition errors; fix obvious ones silently. " +
  "Reply with only the English translation.";
const EXPLAIN_SYSTEM = "You are a blunt, accurate Japanese tutor for an English-speaking beginner who is moving to " +
  "Okinawa and watches anime. No praise, no filler. Short plain sentences. Use romaji in brackets after any " +
  "Japanese you quote.";

let client = null, clientKey = "";
let noFallbacks = false;

function claude(key) {
  if (!client || clientKey !== key) {
    client = new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true, maxRetries: 2 });
    clientKey = key;
  }
  return client;
}

function friendlyError(e) {
  const s = e?.status;
  if (s === 401) return new Error("Claude rejected the API key. Check it in Settings.");
  if (s === 403) return new Error("This API key isn't allowed to use that model.");
  if (s === 429) return new Error("Claude is rate limiting this key or it's out of credit; try again in a minute.");
  if (s >= 500) return new Error("Claude is overloaded right now. Try again in a moment.");
  if (/fetch|network|connection/i.test(e?.message || "")) return new Error("Couldn't reach Claude (no internet?).");
  return new Error(e?.message || String(e));
}

export async function askClaude(settings, system, prompt, maxTokens = 16000) {
  const key = (settings.apiKey || "").trim();
  if (!key) throw new Error("Add your Claude API key in Settings.");
  const params = {
    model: settings.translateModel || "claude-opus-5-5",
    max_tokens: maxTokens,
    system,
    messages: [{ role: "user", content: prompt }],
    output_config: { effort: "low" },
  };
  if (!noFallbacks && params.model !== "claude-haiku-5-5") {
    params.betas = ["server-side-fallback-2026-07-01"];
    params.fallbacks = "default";
  }
  let msg;
  try {
    msg = await claude(key).beta.messages.create(params);
  } catch (e) {
    if (params.fallbacks && e?.status === 400 && /fallback/i.test(e.message || "")) {
      noFallbacks = true;
      return askClaude(settings, system, prompt, maxTokens);
    }
    throw friendlyError(e);
  }
  if (msg.stop_reason === "refusal") throw new Error("Claude declined this one.");
  return msg.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
}

export function explain(settings, kind, text) {
  const prompt = kind === "culture"
    ? `Line from my screen: ${text}\nGive the cultural context a learner should know: politeness level and who talks like this, references, customs, and whether it would sound natural in Okinawa. Under 150 words.`
    : `Line from my screen: ${text}\nBreak down the grammar piece by piece: each particle, verb form and ending and what it does. Then the literal meaning. Under 200 words.`;
  return askClaude(settings, EXPLAIN_SYSTEM, prompt);
}

/* ---------------------------------------------------------------- the whole job */
// Japanese text in, everything the result card shows out.
export async function translateText(jp, settings, onStatus = () => {}) {
  jp = jp.replace(/．．．/g, "…").trim();
  if (!jp) return { jp: "", en: "", romaji: "", reading: "", tokens: [], kanji: [], culture: [] };
  const words = breakdown(jp);
  let en = "", engine = settings.translateEngine === "claude" ? "claude" : "offline";
  if (engine === "claude") {
    try {
      en = await askClaude(settings, CLAUDE_TRANSLATE, jp, 4000);
    } catch (e) {
      onStatus(`Claude failed (${e.message}); using the offline translator.`);
      engine = "offline";
    }
  }
  if (engine === "offline") en = (await call("translate", { text: jp })).en;
  return { ...(await words), en, engine };
}
