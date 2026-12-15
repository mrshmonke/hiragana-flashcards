// Word breakdown for the Translate tab: splits a Japanese line into words (kuromoji),
// gives each its reading, romaji, part of speech, dictionary form, grammar note and
// meanings (JMdict, the in-context sense first), plus kanji details and culture notes.
// Port of the analysis in screen-translate/engine.py, so the phone matches the Linux app.
import { kanaToRomaji, kataToHira, wordRomaji } from "./romaji.js";
import { POS, FORMS, PARTICLES, AUX, CULTURE } from "./notes.js";

const BASE = new URL("./", import.meta.url);
const VENDOR = new URL("../vendor/kuromoji/", import.meta.url);

/* ---------------------------------------------------------------- loading */
let tokenizerP = null;
let dictP = null;
let kanjiP = null;
let JM = null; // { pos: [...], misc: [...], e: [[kanji[], kana[], common, senses]], index: Map }
let KD = null;

function loadScript(src) {
  return new Promise((res, rej) => {
    if (globalThis.kuromoji) return res();
    const s = document.createElement("script");
    s.src = src;
    s.onload = res;
    s.onerror = () => rej(new Error("Couldn't load the word splitter. Check your connection and try again."));
    document.head.appendChild(s);
  });
}

export function loadTokenizer() {
  tokenizerP ??= (async () => {
    await loadScript(new URL("kuromoji.js", VENDOR).href);
    return await new Promise((res, rej) =>
      globalThis.kuromoji.builder({ dicPath: new URL("dict/", VENDOR).pathname /* kuromoji path.joins this, which breaks a full URL */ }).build((err, t) =>
        err ? rej(new Error("Couldn't load the word splitter dictionary.")) : res(t)));
  })();
  tokenizerP.catch(() => { tokenizerP = null; });
  return tokenizerP;
}

async function fetchJSON(name) {
  const r = await fetch(new URL("data/" + name, BASE));
  if (!r.ok) throw new Error(`Couldn't download the dictionary (${r.status}).`);
  return r.json();
}

export function loadDictionary() {
  dictP ??= (async () => {
    const d = await fetchJSON("jmdict.json");
    const index = new Map();
    d.e.forEach((e, i) => {
      for (const f of [...e[0], ...e[1]]) {
        const a = index.get(f);
        if (a) { if (a[a.length - 1] !== i) a.push(i); } else index.set(f, [i]);
      }
    });
    d.index = index;
    JM = d;
    return d;
  })();
  dictP.catch(() => { dictP = null; });
  return dictP;
}

export function loadKanji() {
  kanjiP ??= fetchJSON("kanjidic.json").then((k) => (KD = k));
  kanjiP.catch(() => { kanjiP = null; });
  return kanjiP;
}

export const loadAll = () => Promise.all([loadTokenizer(), loadDictionary(), loadKanji()]);

/* ---------------------------------------------------------------- dictionary */
const COMMON_POS = {
  "verb": ["verb"], "adverb": ["adverb"], "i-adjective": ["adjective (keiyoushi)"],
  "na-adjective": ["adjectival nouns"], "noun": ["noun"], "pronoun": ["pronoun"],
  "particle": ["particle"], "interjection": ["interjection"], "conjunction": ["conjunction"],
  "suffix": ["suffix"], "prefix": ["prefix"], "pre-noun word": ["pre-noun"],
  "ending (auxiliary)": ["auxiliary"],
};

export const isKanji = (ch) => {
  const o = ch.codePointAt(0);
  return (o >= 0x4e00 && o <= 0x9fff) || (o >= 0x3400 && o <= 0x4dbf) || ch === "々";
};
const isKanaOnly = (s) => [...s].every((c) => { const o = c.codePointAt(0); return o >= 0x3040 && o <= 0x30ff; });
const inDict = (s) => !!JM?.index.has(s);

/* Meanings for a word, most likely first.
   JMdict lists many words per spelling (いっぱい: 一敗 "one defeat" and 一杯 "full, a lot"),
   so pick the entry the word splitter points at (its dictionary form), then the one whose
   reading matches, then common words; and within it put the senses for this part of
   speech first (いっぱい as an adverb: "a lot", not "cupful"). */
// Everyday words written in kana that share their reading with rarer words
// (なる: 成る "become", not 生る "bear fruit"): the spelling people mean.
const KANA_MEANS = {
  "なる": "成る", "いる": "居る", "いく": "行く", "ある": "有る", "くる": "来る", "みる": "見る",
  "おく": "置く", "しまう": "仕舞う", "くれる": "呉れる", "もらう": "貰う", "あげる": "上げる",
  "できる": "出来る", "いう": "言う", "わかる": "分かる", "ない": "無い", "こと": "事", "もの": "物",
  "ところ": "所", "とき": "時", "ため": "為", "よう": "様", "ほう": "方", "いい": "良い", "よい": "良い",
  "やる": "遣る", "かける": "掛ける", "つく": "付く", "とる": "取る", "かえる": "帰る", "きく": "聞く",
  "いただく": "頂く", "くださる": "下さる", "ござる": "御座る", "すみません": "済みません", "まだ": "未だ",
};

export function gloss(lemma, surface, readingHira, pos) {
  if (!JM) return [];
  // A conjugated word (し from する) is looked up by its dictionary form only, so the
  // fragment can't match an unrelated word (し = 市 "city").
  let ids = [...(JM.index.get(lemma) || [])];
  if (!ids.length && surface !== lemma) ids = [...(JM.index.get(surface) || [])];
  if (!ids.length) return [];
  const reading = lemma !== surface ? (isKanaOnly(lemma) ? kataToHira(lemma) : "") : readingHira;
  const kanaWord = isKanaOnly(lemma);
  const want = COMMON_POS[pos] || [];
  const posOf = (sense) => sense[0].map((p) => JM.pos[p]).join(" ");
  const score = (e) => {
    const forms = [...e[0], ...e[1]];
    let sc = 0;
    if ([...lemma].some(isKanji) && e[0].includes(lemma)) sc += 100;
    if (KANA_MEANS[lemma] && e[0].includes(KANA_MEANS[lemma])) sc += 100;
    if (reading && e[1].some((k) => kataToHira(k) === reading)) sc += 40;
    if (forms.includes(surface)) sc += 20;
    if (want.length && e[3].some((s) => want.some((w) => posOf(s).includes(w)))) sc += 25;
    // written in kana: prefer words usually written in kana (いる = 居る, not 射る)
    if (kanaWord && (!e[0].length || e[3].some((s) => s[1].some((m) => JM.misc[m].includes("kana alone"))))) sc += 20;
    if (e[2] & 1) sc += 15;
    sc += (e[2] >> 1) / 5; // how common, 0-20
    return sc;
  };
  let best = null, bestScore = -1;
  for (const i of ids) {
    const s = score(JM.e[i]);
    if (s > bestScore) { best = JM.e[i]; bestScore = s; }
  }
  const kanaOnly = isKanaOnly(surface);
  const senseScore = (sense) => {
    const sp = posOf(sense);
    let sc = want.length && want.some((w) => sp.includes(w)) ? 2 : 0;
    if (kanaOnly && sense[1].some((m) => JM.misc[m].includes("kana alone"))) sc += 1;
    return sc;
  };
  return best[3]
    .map((s, i) => [s, i])
    .sort((a, b) => senseScore(b[0]) - senseScore(a[0]) || a[1] - b[1])
    .slice(0, 4)
    .map(([s]) => s[2].join(", "));
}

/* ---------------------------------------------------------------- word splitting */
// The dictionary picks the formal reading for some everyday words; use the one people say.
const READING_OVERRIDES = {
  "明日": "アシタ", "明後日": "アサッテ", "一昨日": "オトトイ", "昨日": "キノウ", "今日": "キョウ",
  "今朝": "ケサ", "今年": "コトシ", "一人": "ヒトリ", "二人": "フタリ", "大人": "オトナ", "一日": "イチニチ",
  "何処": "ドコ",
};

// kuromoji (IPADIC) part of speech -> the labels the Linux app shows
function posLabel(w) {
  const p = w.pos, d = w.pos_detail_1;
  switch (p) {
    case "名詞":
      if (d === "代名詞") return "pronoun";
      if (d === "形容動詞語幹") return "na-adjective";
      if (d === "接尾") return "suffix";
      return "noun";
    case "動詞": return d === "接尾" ? "ending (auxiliary)" : "verb";
    case "形容詞": return d === "接尾" ? "suffix" : "i-adjective";
    case "接頭詞": return "prefix";
    case "フィラー": return "interjection";
    case "記号": return "punctuation";
    default: return POS[p] || p;
  }
}
const FORM_OF = (cf) => {
  if (!cf || cf === "*") return "";
  if (cf.startsWith("連用")) return FORMS["連用形"];
  if (cf === "基本形") return FORMS["終止形"];
  if (cf.startsWith("未然")) return cf === "未然ウ接続" ? FORMS["意志推量形"] : FORMS["未然形"];
  if (cf.startsWith("仮定")) return FORMS["仮定形"];
  if (cf.startsWith("命令")) return FORMS["命令形"];
  if (cf === "体言接続" || cf === "連体化") return FORMS["連体形"];
  if (cf === "ガル接続" || cf === "語幹") return FORMS["語幹"];
  return "";
};
const JM_TO_LABEL = [
  ["adjective (keiyoushi)", "i-adjective"], ["adjectival nouns", "na-adjective"], ["verb", "verb"],
  ["adverb", "adverb"], ["interjection", "interjection"], ["pronoun", "pronoun"], ["noun", "noun"],
  ["expressions", "expression"], ["particle", "particle"], ["suffix", "suffix"], ["prefix", "prefix"],
];

// Spoken and manga spellings the word splitter doesn't know (すげえ, とーちゃん, マジかよ):
// rejoin pieces when the whole is a dictionary word and the split looks broken.
function mergeBroken(words) {
  const suspicious = (w, prev) =>
    w.word_type === "UNKNOWN" ||
    (w.pos === "動詞" && w.pos_detail_1 === "非自立" && !(prev && ["て", "で"].includes(prev.surface_form))) ||
    (w.pos === "名詞" && w.pos_detail_1 === "固有名詞" && w.surface_form.length === 1);
  const norm = (s) => s.replace(/([ぁ-ゖ])ー/g, (m, c) => c + ({ a: "あ", i: "い", u: "う", e: "い", o: "う" }[kanaToRomaji(c).slice(-1)] || "ー"));
  const out = [];
  for (let i = 0; i < words.length;) {
    let done = false;
    for (let n = Math.min(5, words.length - i); n >= 2 && !done; n--) {
      const span = words.slice(i, i + n);
      if (span.some((w) => w.pos === "記号")) continue;
      if (!span.some((w, k) => suspicious(w, k ? span[k - 1] : words[i - 1]))) continue;
      const surface = span.map((w) => w.surface_form).join("");
      const key = inDict(surface) ? surface : inDict(norm(surface)) ? norm(surface) : "";
      if (!key) continue;
      const e = JM.e[JM.index.get(key)[0]];
      const sp = e[3][0][0].map((p) => JM.pos[p]).join(" ");
      const label = (JM_TO_LABEL.find(([k]) => sp.includes(k)) || [, "expression"])[1];
      const reading = isKanaOnly(surface) ? surface : span.map((w) => (w.reading && w.reading !== "*" ? w.reading : w.surface_form)).join("");
      out.push({ surface_form: surface, merged: true, label, basic_form: key, reading });
      i += n;
      done = true;
    }
    if (!done) out.push(words[i++]);
  }
  return out;
}

// Manga writes some words in katakana for effect (ヤバい, スゴい). The splitter only knows
// them in hiragana, so split a copy with those spelled in hiragana, then put the original
// characters back (same length, so positions line up).
function hiraganaCopy(text) {
  return text.replace(/([ァ-ヶー]{2,})([ぁ-ゖ]{1,3})/g, (m, kata, hira) => {
    if (inDict(kata)) return m;
    for (let k = hira.length; k >= 1; k--) {
      if (inDict(kataToHira(kata) + hira.slice(0, k))) return kataToHira(kata) + hira;
    }
    return m;
  });
}

const SPECIAL_ROMAJI = { "こんにちは": "konnichiwa", "こんばんは": "konbanwa" };

export async function analyse(text) {
  const tok = await loadTokenizer();
  await loadDictionary();
  const toks = [];
  const copy = hiraganaCopy(text);
  const raw = tok.tokenize(copy);
  if (copy !== text) {
    let at = 0;
    for (const w of raw) {
      const n = w.surface_form.length;
      if (text.slice(at, at + n) !== w.surface_form) { w.basic_form_kata = true; w.surface_form = text.slice(at, at + n); }
      at += n;
    }
  }
  const words = mergeBroken(raw);
  for (const w of words) {
    const surface = w.surface_form;
    if (!w.merged && (w.pos === "記号" || /^\s+$/.test(surface))) {
      toks.push({ surface, punct: true, romaji: kanaToRomaji(surface) });
      continue;
    }
    let label = w.merged ? w.label : posLabel(w);
    // casual explanatory ん/の (しているんだ): a particle, as the Linux app shows it
    const explanatory = w.pos === "名詞" && w.pos_detail_1 === "非自立" && ["ん", "の"].includes(surface);
    if (explanatory) label = "particle";
    let kana = w.reading && w.reading !== "*" ? w.reading : surface;
    kana = READING_OVERRIDES[surface] || kana;
    const isKata = [...surface].every((c) => { const o = c.codePointAt(0); return o >= 0x30a0 && o <= 0x30ff; });
    const reading = isKata ? kana : kataToHira(kana);
    const lemma = w.basic_form && w.basic_form !== "*" ? w.basic_form : surface;
    let note = "";
    if (explanatory) {
      note = PARTICLES["ん"];
    } else if (w.pos === "助詞") {
      note = ["て", "で"].includes(surface) && w.pos_detail_1 === "接続助詞" ? PARTICLES["て"] : PARTICLES[surface] || "";
    } else if (w.pos === "助動詞" || (w.pos === "動詞" && w.pos_detail_1 === "接尾")) {
      note = AUX[lemma] || "";
    }
    const form = FORM_OF(w.conjugated_form);
    toks.push({
      surface, reading,
      romaji: SPECIAL_ROMAJI[surface] || wordRomaji(kana, w.pos === "助詞", surface),
      pos: label,
      lemma,
      form: lemma !== surface ? form : "",
      note,
      kanji: [...surface].filter(isKanji),
      _pos1: w.pos || "", _pos2: w.pos_detail_1 || "",
    });
  }
  // a word ending in small っ (しまっ+た): show the doubled consonant (shimat)
  for (let i = 0; i < toks.length - 1; i++) {
    const t = toks[i], nxt = toks[i + 1];
    if (!t.punct && !nxt.punct && /[っッ]$/.test(t.reading)) {
      const tail = kanaToRomaji(nxt.reading);
      const both = kanaToRomaji(t.reading + nxt.reading);
      if (both.endsWith(tail)) t.romaji = both.slice(0, both.length - tail.length);
    }
  }
  // helper verbs after a te-form (ている, てしまう, てください...)
  toks.forEach((t, i) => {
    if (t.punct || t._pos1 !== "動詞" || i === 0) return;
    const prev = toks[i - 1];
    if (!prev.punct && ["て", "で"].includes(prev.surface) && t._pos2 === "非自立") {
      t.note = AUX[t.lemma] || "";
    }
  });
  for (const t of toks) {
    if (t.punct) continue;
    const func = ["助詞", "助動詞"].includes(t._pos1) || ["ending (auxiliary)", "particle"].includes(t.pos);
    t.meaning = !func || !t.note ? gloss(t.lemma, t.surface, kataToHira(t.reading), t.pos) : [];
    delete t._pos1; delete t._pos2;
  }
  return toks;
}

const NOT_GLUED = ["だ", "です", "でしょう", "だろう", "らしい", "みたい", "ようだ", "そうだ"];

/* Romaji for the whole line, with endings glued onto their word (tabeteshimatta ->
   tabete shimatta) and small っ carried across word boundaries. */
export function romajiLine(toks) {
  const groups = []; // [kana, forcedRomajiOrNull, trailingPunct]
  let prev = null;
  for (const t of toks) {
    if (t.punct) {
      if (groups.length) groups[groups.length - 1][2] += t.romaji.trim();
      prev = t;
      continue;
    }
    const kana = t.reading;
    const forced = t.pos === "particle" && ["は", "へ", "を"].includes(t.surface) ? t.romaji : null;
    const afterPred = prev && !prev.punct && ["verb", "i-adjective", "ending (auxiliary)"].includes(prev.pos);
    const last = groups[groups.length - 1];
    const glue = last && !last[2] && (
      (t.pos === "ending (auxiliary)" && !NOT_GLUED.includes(t.lemma)) ||
      t.pos === "suffix" ||
      (t.pos === "particle" && ["て", "で", "ば", "たら", "ちゃ", "じゃ"].includes(t.surface) && afterPred) ||
      (prev && prev.pos === "prefix"));
    const special = SPECIAL_ROMAJI[t.surface] ?? null;
    if (glue && forced === null && special === null && last[1] === null) last[0] += kana;
    else groups.push([kana, forced ?? special, ""]);
    prev = t;
  }
  return groups.map(([k, f, p]) => (f !== null ? f : kanaToRomaji(k)) + p).join(" ").trim();
}

export const readingLine = (toks) => toks.map((t) => (t.punct ? t.surface : t.reading)).join("");

/* ---------------------------------------------------------------- kanji and culture */
export async function kanjiInfo(ch) {
  await loadKanji();
  const k = KD[ch];
  if (!k) return null;
  return {
    char: ch, meanings: k.m, on: k.on, kun: k.kun, strokes: k.s, grade: k.g, jlpt: k.j,
    words: k.w.map(([word, reading, meaning]) => ({ word, reading, meaning })),
  };
}

export function gradeText(g) {
  if (!g) return "";
  if (g <= 6) return `school grade ${g}`;
  return { 8: "everyday (secondary school)", 9: "name kanji", 10: "name kanji" }[g] || "";
}

function politenessNote(lemmas) {
  if (lemmas.some((l) => ["おっしゃる", "いらっしゃる", "申す", "参る", "致す", "召し上がる", "ござる", "ございます"].includes(l))) {
    return "Keigo: this uses honorific/humble language (formal, business or customer-service speech).";
  }
  if (lemmas.includes("ます") || lemmas.includes("です")) {
    return "Polite (です/ます) speech: what you'd use with strangers, shop staff and at work.";
  }
  return "";
}

export function culture(toks, text) {
  const seen = new Set(), out = [];
  for (const t of toks) {
    if (t.punct) continue;
    for (const k of [t.surface, t.lemma]) {
      const n = CULTURE[k];
      if (n && !seen.has(n)) { seen.add(n); out.push(n); break; }
    }
  }
  for (const [k, n] of Object.entries(CULTURE)) {
    if (k.length >= 3 && text.includes(k) && !seen.has(n)) { seen.add(n); out.push(n); }
  }
  const p = politenessNote(toks.filter((t) => !t.punct).map((t) => t.lemma));
  if (p) out.unshift(p);
  return out;
}

/* Everything except the English, for a line of Japanese. */
export async function breakdown(jp) {
  const toks = await analyse(jp);
  const kanji = [];
  for (const t of toks) for (const c of t.kanji || []) if (!kanji.includes(c)) kanji.push(c);
  return { jp, romaji: romajiLine(toks), reading: readingLine(toks), tokens: toks, kanji, culture: culture(toks, jp) };
}
