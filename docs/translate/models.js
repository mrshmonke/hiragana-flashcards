// The two offline models behind the Translate tab, run on the phone with ONNX Runtime:
//   manga-ocr (kha-white/manga-ocr-base) reads Japanese from a picture, and
//   FuguMT (staka/fugumt-ja-en) translates it into English.
// They are the same models the Linux Screen Translate app uses, in 8-bit ONNX form,
// decoded greedily like the Linux app (beam search made FuguMT ramble there).
// The runtime (ort) and the tokenizer class are passed in, so the same code runs in the
// browser worker and in the Node test (screen-translate/test_web_models.mjs).

export const HUB = "https://huggingface.co/";
export const OCR_REPO = "onnx-community/manga-ocr-base-ONNX";
export const OCR_VOCAB_REPO = "mayocream/manga-ocr-onnx"; // vocab.txt (the ONNX repo has none)
export const MT_REPO = "Kadonox/fugumt-ja-en-onnx";

export const FILES = {
  ocrEncoder: OCR_REPO + "/resolve/main/onnx/encoder_model_quantized.onnx",
  ocrDecoder: OCR_REPO + "/resolve/main/onnx/decoder_model_quantized.onnx",
  ocrVocab: OCR_VOCAB_REPO + "/resolve/main/vocab.txt",
  mtEncoder: MT_REPO + "/resolve/main/onnx/encoder_model_quantized.onnx",
  mtDecoder: MT_REPO + "/resolve/main/onnx/decoder_model_merged_quantized.onnx",
  mtTokenizer: MT_REPO + "/resolve/main/tokenizer.json",
  mtTokenizerConfig: MT_REPO + "/resolve/main/tokenizer_config.json",
};

/* ---------------------------------------------------------------- OCR */
export const OCR_SIZE = 224;

// pixels: RGBA bytes of the crop already resized to 224x224. manga-ocr turns the picture
// grey first (convert("L").convert("RGB")), then scales to -1..1.
export function ocrPixels(ort, rgba) {
  const n = OCR_SIZE * OCR_SIZE;
  const out = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    // PIL's L conversion: L = R * 299/1000 + G * 587/1000 + B * 114/1000, rounded
    const l = Math.round((r * 299 + g * 587 + b * 114) / 1000);
    const v = (l / 255 - 0.5) / 0.5;
    out[i] = v; out[n + i] = v; out[2 * n + i] = v;
  }
  return new ort.Tensor("float32", out, [1, 3, OCR_SIZE, OCR_SIZE]);
}

const CLS = 2, SEP = 3;

export async function ocrRead(ort, sessions, vocab, pixels, maxLength = 300) {
  const enc = await sessions.encoder.run({ pixel_values: pixels });
  const hidden = enc.last_hidden_state;
  const ids = [CLS];
  for (let step = 0; step < maxLength; step++) {
    const input = new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]);
    const out = await sessions.decoder.run({ input_ids: input, encoder_hidden_states: hidden });
    const logits = out.logits;
    const V = logits.dims[2];
    const data = logits.data;
    const base = (ids.length - 1) * V;
    let best = 0, bestV = -Infinity;
    for (let v = 0; v < V; v++) if (data[base + v] > bestV) { bestV = data[base + v]; best = v; }
    ids.push(best);
    if (best === SEP) break;
  }
  const text = ids
    .map((id) => vocab[id] || "")
    .filter((t) => !/^\[(PAD|UNK|CLS|SEP|MASK)\]$/.test(t))
    .map((t) => t.replace(/^##/, ""))
    .join("");
  return ocrCleanup(text);
}

// manga-ocr's post-processing: no spaces, … as ..., runs of ・/. as dots, and
// half-width letters and digits made full-width (jaconv.h2z ascii+digit).
export function ocrCleanup(text) {
  let t = text.replace(/\s+/g, "").replace(/…/g, "...");
  t = t.replace(/[・.]{2,}/g, (m) => ".".repeat(m.length));
  return t.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
}

export const parseVocab = (txt) => txt.split(/\r?\n/);

/* ---------------------------------------------------------------- translation */
// The converted tokenizer.json has two slips against the model's own SentencePiece file
// (source.spm): its unknown-token id points at "▁" (so text after a space splits
// differently, マジ -> "madji"), and its NFKC normaliser was dropped. Fixing both gives
// exactly the token ids the Python MarianTokenizer gives (checked in the Node test).
export function fixMtTokenizerJson(j) {
  j.model.unk_id = 1;
  j.normalizer = null; // done with String.normalize("NFKC") before encoding
  return j;
}
const MT_PAD = 32000, MT_EOS = 0, MT_LAYERS = 6, MT_HEADS = 8, MT_HEAD_DIM = 64;

// Manga-style text the translator wasn't trained on: drawn-out small vowels (なぁ),
// full-width !? and ellipses. (mt_clean in engine.py)
export function mtClean(s) {
  s = s.replace(/([ぁ-ゖ])[ぁぃぅぇぉっー〜～]+(?=[。！？!?…」]|$)/g, "$1");
  s = s.replace(/！/g, "!").replace(/？/g, "?").replace(/…/g, "...").replace(/‥/g, "..");
  s = s.replace(/[!?]{2,}/g, (m) => (m.includes("?") ? "?!" : "!"));
  if (!/[。.!?]$/.test(s)) s += "。";
  return s;
}

export function splitSentences(text) {
  const parts = (text.match(/[^。！？!?\n]+[。！？!?」』）)]*/g) || []).map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts : [text];
}

export function tidyEnglish(en) {
  en = en.replace(/\s+/g, " ").trim();
  en = en.replace(/(^|[.!?]\s+)([a-z])/g, (m, a, b) => a + b.toUpperCase());
  return en.replace(/\bi\b/g, "I");
}

function bannedByNgram(ids, n) {
  // no_repeat_ngram_size: tokens that would repeat an n-gram already generated
  const banned = new Set();
  if (ids.length < n) return banned;
  const prefix = ids.slice(ids.length - n + 1).join(",");
  for (let i = 0; i + n <= ids.length; i++) {
    if (ids.slice(i, i + n - 1).join(",") === prefix) banned.add(ids[i + n - 1]);
  }
  return banned;
}

async function translateOne(ort, sessions, tokenizer, sentence) {
  const enc = tokenizer.encode(sentence.normalize("NFKC"));
  let srcIds = enc.ids ?? enc.input_ids ?? enc;
  if (srcIds[srcIds.length - 1] !== MT_EOS) srcIds = [...srcIds, MT_EOS];
  srcIds = srcIds.slice(0, 256);
  const L = srcIds.length;
  const input_ids = new ort.Tensor("int64", BigInt64Array.from(srcIds, BigInt), [1, L]);
  const attention_mask = new ort.Tensor("int64", new BigInt64Array(L).fill(1n), [1, L]);
  const { last_hidden_state } = await sessions.encoder.run({ input_ids, attention_mask });

  const empty = () => new ort.Tensor("float32", new Float32Array(0), [1, MT_HEADS, 0, MT_HEAD_DIM]);
  let past = {};
  for (let i = 0; i < MT_LAYERS; i++) {
    for (const kind of ["decoder", "encoder"]) for (const kv of ["key", "value"]) {
      past[`past_key_values.${i}.${kind}.${kv}`] = empty();
    }
  }
  const out = [MT_PAD];
  const maxNew = Math.min(256, 12 + 3 * [...sentence].length);
  for (let step = 0; step < maxNew; step++) {
    const feeds = {
      input_ids: new ort.Tensor("int64", BigInt64Array.from([BigInt(out[out.length - 1])]), [1, 1]),
      encoder_attention_mask: attention_mask,
      encoder_hidden_states: last_hidden_state,
      use_cache_branch: new ort.Tensor("bool", [step > 0], [1]),
      ...past,
    };
    const res = await sessions.decoder.run(feeds);
    const logits = res.logits.data;
    const V = res.logits.dims[2];
    const banned = bannedByNgram(out.slice(1), 3);
    banned.add(MT_PAD);
    let best = MT_EOS, bestV = -Infinity;
    for (let v = 0; v < V; v++) {
      if (banned.has(v)) continue;
      if (logits[v] > bestV) { bestV = logits[v]; best = v; }
    }
    const next = {};
    for (const [k, t] of Object.entries(res)) {
      if (k.startsWith("present.")) {
        const name = "past_key_values." + k.slice(8);
        // On the cached branch the encoder keys/values don't change; keep the first ones.
        next[name] = step > 0 && k.includes(".encoder.") ? past[name] : t;
      }
    }
    past = next;
    if (best === MT_EOS) break;
    out.push(best);
  }
  return tokenizer.decode(out.slice(1), { skip_special_tokens: true });
}

export async function translate(ort, sessions, tokenizer, text) {
  const parts = splitSentences(text).map(mtClean);
  const en = [];
  for (const p of parts) en.push((await translateOne(ort, sessions, tokenizer, p)).trim());
  return tidyEnglish(en.join(" "));
}
