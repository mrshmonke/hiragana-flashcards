// Kana to Hepburn romaji, the way a textbook writes it (no macrons: ou, ei, ā -> aa).
// Port of screen-translate/romaji.py, so the phone and the Linux app spell things the same.

export function kataToHira(s) {
  let out = "";
  for (const ch of s) {
    const o = ch.codePointAt(0);
    out += o >= 0x30a1 && o <= 0x30f6 ? String.fromCodePoint(o - 0x60) : ch;
  }
  return out;
}

const BASE = {
  "あ": "a", "い": "i", "う": "u", "え": "e", "お": "o",
  "か": "ka", "き": "ki", "く": "ku", "け": "ke", "こ": "ko",
  "が": "ga", "ぎ": "gi", "ぐ": "gu", "げ": "ge", "ご": "go",
  "さ": "sa", "し": "shi", "す": "su", "せ": "se", "そ": "so",
  "ざ": "za", "じ": "ji", "ず": "zu", "ぜ": "ze", "ぞ": "zo",
  "た": "ta", "ち": "chi", "つ": "tsu", "て": "te", "と": "to",
  "だ": "da", "ぢ": "ji", "づ": "zu", "で": "de", "ど": "do",
  "な": "na", "に": "ni", "ぬ": "nu", "ね": "ne", "の": "no",
  "は": "ha", "ひ": "hi", "ふ": "fu", "へ": "he", "ほ": "ho",
  "ば": "ba", "び": "bi", "ぶ": "bu", "べ": "be", "ぼ": "bo",
  "ぱ": "pa", "ぴ": "pi", "ぷ": "pu", "ぺ": "pe", "ぽ": "po",
  "ま": "ma", "み": "mi", "む": "mu", "め": "me", "も": "mo",
  "や": "ya", "ゆ": "yu", "よ": "yo",
  "ら": "ra", "り": "ri", "る": "ru", "れ": "re", "ろ": "ro",
  "わ": "wa", "ゐ": "i", "ゑ": "e", "を": "o", "ん": "n",
  "ゔ": "vu", "ぁ": "a", "ぃ": "i", "ぅ": "u", "ぇ": "e", "ぉ": "o",
  "ゃ": "ya", "ゅ": "yu", "ょ": "yo", "ゎ": "wa",
};
const SMALL_Y = { "ゃ": "a", "ゅ": "u", "ょ": "o" };
const SMALL_V = { "ぁ": "a", "ぃ": "i", "ぅ": "u", "ぇ": "e", "ぉ": "o" };
const PUNCT = {
  "。": ".", "、": ",", "！": "!", "？": "?", "「": '"', "」": '"', "『": '"', "』": '"',
  "・": " ", "　": " ", "～": "~", "…": "...", "（": "(", "）": ")", "：": ":",
};
const isAlpha = (c) => /^[a-z]$/i.test(c);

export function kanaToRomaji(text) {
  const s = [...kataToHira(text)];
  const out = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const nxt = s[i + 1] || "";
    if (ch === "っ") {
      // doubles the next consonant (っち -> tchi), or a glottal stop at the end
      const r = nxt ? kanaToRomaji(s.slice(i + 1, i + 3).join("")).slice(0, 1) : "";
      out.push(r === "c" ? "t" : isAlpha(r) && !"aeiou".includes(r) ? r : "");
      i += 1;
      continue;
    }
    if (ch === "ー") {
      const prev = out[out.length - 1] || "";
      const last = prev.slice(-1);
      out.push(last && "aeiou".includes(last) ? last : "-");
      i += 1;
      continue;
    }
    if (ch in BASE && nxt in SMALL_Y && !(ch in SMALL_Y)) {
      const b = BASE[ch];
      out.push(["shi", "chi", "ji"].includes(b) ? b.slice(0, -1) + SMALL_Y[nxt] : b.slice(0, -1) + "y" + SMALL_Y[nxt]);
      i += 2;
      continue;
    }
    if (ch in BASE && nxt in SMALL_V && !(ch in SMALL_V)) {
      const b = BASE[ch];
      if (["fu", "vu", "tsu"].includes(b)) out.push(b.slice(0, -1) + SMALL_V[nxt]);
      else if ((b === "te" || b === "de") && nxt === "ぃ") out.push(b[0] + "i");
      else if (["shi", "chi", "ji"].includes(b) && nxt === "ぇ") out.push(b.slice(0, -1) + "e");
      else if (b === "u") out.push("w" + SMALL_V[nxt]);
      else out.push(b.slice(0, -1) + SMALL_V[nxt]);
      i += 2;
      continue;
    }
    if (ch === "ん") {
      // n' before a vowel or y so "kan'i" isn't read "kani"
      const nb = BASE[nxt] || "";
      out.push("aiueoy".includes(nb.slice(0, 1)) && nb ? "n'" : "n");
      i += 1;
      continue;
    }
    out.push(BASE[ch] ?? PUNCT[ch] ?? ch);
    i += 1;
  }
  return out.join("");
}

// Romaji for one word; the particles は/へ/を are read wa/e/o.
export function wordRomaji(reading, isParticle = false, surface = "") {
  if (isParticle) {
    if (surface === "は") return "wa";
    if (surface === "へ") return "e";
    if (surface === "を") return "o";
  }
  return kanaToRomaji(reading);
}
