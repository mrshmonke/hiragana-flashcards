"""Kana to Hepburn romaji, the way a textbook writes it (no macrons: ou, ei, ā -> aa)."""

def kata_to_hira(s):
    out = []
    for ch in s:
        o = ord(ch)
        out.append(chr(o - 0x60) if 0x30A1 <= o <= 0x30F6 else ch)
    return "".join(out)


_BASE = {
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
}
_SMALL_Y = {"ゃ": "a", "ゅ": "u", "ょ": "o"}
_SMALL_V = {"ぁ": "a", "ぃ": "i", "ぅ": "u", "ぇ": "e", "ぉ": "o"}
_PUNCT = {"。": ".", "、": ",", "！": "!", "？": "?", "「": '"', "」": '"', "『": '"', "』": '"',
          "・": " ", "　": " ", "～": "~", "…": "...", "（": "(", "）": ")", "：": ":"}


def kana_to_romaji(text):
    s = kata_to_hira(text)
    out = []
    i = 0
    while i < len(s):
        ch = s[i]
        nxt = s[i + 1] if i + 1 < len(s) else ""
        if ch == "っ":
            # doubles the next consonant (っち -> tchi), or a glottal stop at the end
            r = kana_to_romaji(s[i + 1:i + 3])[:1] if nxt else ""
            out.append("t" if r == "c" else (r if r.isalpha() and r not in "aeiou" else ""))
            i += 1
            continue
        if ch == "ー":
            prev = out[-1] if out else ""
            out.append(prev[-1] if prev and prev[-1] in "aeiou" else "-")
            i += 1
            continue
        if ch in _BASE and nxt in _SMALL_Y and ch not in _SMALL_Y:
            b = _BASE[ch]
            if b in ("shi", "chi", "ji"):
                out.append(b[:-1] + _SMALL_Y[nxt])
            else:
                out.append(b[:-1] + "y" + _SMALL_Y[nxt])
            i += 2
            continue
        if ch in _BASE and nxt in _SMALL_V and ch not in _SMALL_V:
            b = _BASE[ch]
            if b in ("fu", "vu", "tsu"):
                out.append(b[:-1] + _SMALL_V[nxt])
            elif b in ("te", "de") and nxt == "ぃ":
                out.append(b[0] + "i")
            elif b in ("shi", "chi", "ji") and nxt == "ぇ":
                out.append(b[:-1] + "e")
            elif b == "u":
                out.append("w" + _SMALL_V[nxt])
            else:
                out.append(b[:-1] + _SMALL_V[nxt])
            i += 2
            continue
        if ch == "ん":
            # n' before a vowel or y so "kan'i" isn't read "kani"
            nb = _BASE.get(nxt, "")
            out.append("n'" if nb[:1] in ("a", "i", "u", "e", "o", "y") else "n")
            i += 1
            continue
        out.append(_BASE.get(ch, _PUNCT.get(ch, ch)))
        i += 1
    return "".join(out)


def word_romaji(reading, pos1="", surface=""):
    """Romaji for one word; particles は/へ/を are read wa/e/o."""
    if pos1 == "助詞":
        if surface == "は":
            return "wa"
        if surface == "へ":
            return "e"
        if surface == "を":
            return "o"
    return kana_to_romaji(reading)
