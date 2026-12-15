// Runs the reading (OCR) and translation models off the main thread, so the page stays
// smooth. The model files are downloaded once from Hugging Face and kept in the
// browser's storage, so after that everything works offline.
import * as ort from "../vendor/onnxruntime/ort.wasm.min.mjs";
import { Tokenizer } from "../vendor/tokenizers/tokenizers.min.mjs";
import * as M from "./models.js";

ort.env.wasm.wasmPaths = new URL("../vendor/onnxruntime/", import.meta.url).href;
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;

const CACHE = "jp-translate-models-v1";
const url = (f) => M.HUB + M.FILES[f];
const GROUPS = {
  ocr: ["ocrEncoder", "ocrDecoder", "ocrVocab"],
  mt: ["mtEncoder", "mtDecoder", "mtTokenizer", "mtTokenizerConfig"],
};
// Rough sizes in MB for the progress bar before the server tells us the real ones.
const SIZE = { ocrEncoder: 83, ocrDecoder: 29, ocrVocab: 0.03, mtEncoder: 35, mtDecoder: 104, mtTokenizer: 3, mtTokenizerConfig: 0.01 };

const post = (m) => self.postMessage(m);

async function cached(f) {
  const c = await caches.open(CACHE);
  return c.match(url(f));
}

async function haveAll(group) {
  for (const f of GROUPS[group]) if (!(await cached(f))) return false;
  return true;
}

// Download whatever is missing, reporting progress across all the files.
async function download(group) {
  const files = group === "all" ? [...GROUPS.ocr, ...GROUPS.mt] : GROUPS[group];
  const c = await caches.open(CACHE);
  const todo = [];
  for (const f of files) if (!(await c.match(url(f)))) todo.push(f);
  if (!todo.length) return;
  const total = todo.reduce((n, f) => n + SIZE[f] * 1e6, 0);
  let done = 0;
  for (const f of todo) {
    let res;
    try {
      res = await fetch(url(f), { mode: "cors" });
    } catch {
      throw new Error("Couldn't download the models. Check your internet connection and try again.");
    }
    if (!res.ok) throw new Error(`Model download failed (${res.status}). Try again later.`);
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      chunks.push(value);
      got += value.length;
      post({ event: "progress", done: done + got, total: Math.max(total, done + got) });
    }
    done += got;
    const type = f.endsWith("Vocab") ? "text/plain" : f.startsWith("mtTok") ? "application/json" : "application/octet-stream";
    await c.put(url(f), new Response(new Blob(chunks, { type }), { headers: { "Content-Type": type } }));
  }
}

async function bytes(f) {
  const r = await cached(f);
  if (!r) throw new Error("missing " + f);
  return new Uint8Array(await r.arrayBuffer());
}

const OPTS = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };
let ocr = null, mt = null;

async function loadOcr() {
  if (ocr) return ocr;
  await download("ocr");
  post({ event: "status", text: "Loading the text reader..." });
  const vocab = M.parseVocab(await (await cached("ocrVocab")).text());
  ocr = {
    vocab,
    sessions: {
      encoder: await ort.InferenceSession.create(await bytes("ocrEncoder"), OPTS),
      decoder: await ort.InferenceSession.create(await bytes("ocrDecoder"), OPTS),
    },
  };
  return ocr;
}

async function loadMt() {
  if (mt) return mt;
  await download("mt");
  post({ event: "status", text: "Loading the translator..." });
  const tj = M.fixMtTokenizerJson(await (await cached("mtTokenizer")).json());
  const tc = await (await cached("mtTokenizerConfig")).json();
  mt = {
    tokenizer: new Tokenizer(tj, tc),
    sessions: {
      encoder: await ort.InferenceSession.create(await bytes("mtEncoder"), OPTS),
      decoder: await ort.InferenceSession.create(await bytes("mtDecoder"), OPTS),
    },
  };
  return mt;
}

async function handle(m) {
  switch (m.cmd) {
    case "status":
      return { ocr: await haveAll("ocr"), mt: await haveAll("mt"), threads: ort.env.wasm.numThreads };
    case "download":
      await download(m.group || "all");
      return { ok: true };
    case "warmup":
      await loadOcr();
      if (m.mt) await loadMt();
      return { ok: true };
    case "ocr": {
      // m.parts: RGBA pixels of each line of the crop, already scaled to 224x224
      const o = await loadOcr();
      post({ event: "status", text: "Reading the text..." });
      const texts = [];
      for (const p of m.parts) texts.push((await M.ocrRead(ort, o.sessions, o.vocab, M.ocrPixels(ort, p))).trim());
      return { text: texts.filter(Boolean).join("") };
    }
    case "translate": {
      const t = await loadMt();
      post({ event: "status", text: "Translating..." });
      return { en: await M.translate(ort, t.sessions, t.tokenizer, m.text) };
    }
    case "delete":
      ocr = mt = null;
      await caches.delete(CACHE);
      return { ok: true };
    default:
      throw new Error("unknown command " + m.cmd);
  }
}

// One job at a time: the models are big and the phone has one wasm thread for them.
let queue = Promise.resolve();
self.onmessage = (e) => {
  const m = e.data;
  queue = queue.then(async () => {
    try {
      post({ id: m.id, ok: true, ...(await handle(m)) });
    } catch (err) {
      post({ id: m.id, ok: false, error: err?.message || String(err) });
    }
  });
};
