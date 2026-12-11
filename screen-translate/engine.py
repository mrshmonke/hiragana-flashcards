#!/usr/bin/env python3
"""OCR + translation + word breakdown worker for Screen Translate.

Runs inside the app's private Python environment. Talks JSON lines on stdin/stdout:
  -> {"id": 1, "cmd": "translate", "image": "/tmp/crop.png"}
  <- {"id": 1, "ok": true, "jp": "...", "romaji": "...", "en": "...", "tokens": [...], ...}
  <- {"event": "status", "text": "Loading the OCR model..."}   (progress, no id)

Everything runs offline by default: manga-ocr reads the text, a Marian (FuguMT) model
translates, fugashi + UniDic split words, JMdict/KANJIDIC (jamdict) give meanings.
Optional: Claude or DeepL with the user's own key (set in Settings).

  python engine.py --download   pre-download the offline models (installer uses this)
  python engine.py --test IMAGE translate one image and print the result
"""
import json
import os
import re
import sys
import threading
import traceback
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import notes  # noqa: E402
from romaji import kana_to_romaji, kata_to_hira, word_romaji  # noqa: E402

os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")


def _models_cached():
    hub = os.environ.get("HF_HUB_CACHE") or os.path.join(
        os.environ.get("HF_HOME", os.path.expanduser("~/.cache/huggingface")), "hub")
    have = lambda name: os.path.isdir(os.path.join(hub, "models--" + name.replace("/", "--"), "snapshots"))
    return have("kha-white/manga-ocr-base") and (have("staka/fugumt-ja-en") or have("Helsinki-NLP/opus-mt-ja-en"))


# Once the models are on disk, don't ask huggingface.co about updates on every start
# (that check alone added ~15 s when the site was slow). --download still goes online.
if "--download" not in sys.argv and _models_cached():
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

CONFIG = os.path.join(os.environ.get("XDG_CONFIG_HOME", os.path.expanduser("~/.config")),
                      "jp-screen-translate", "settings.json")
OCR_MODEL = "kha-white/manga-ocr-base"
MT_MODEL_DEFAULT = "staka/fugumt-ja-en"
MT_MODEL_FALLBACK = "Helsinki-NLP/opus-mt-ja-en"
CLAUDE_MODEL_DEFAULT = "claude-opus-5-5"

_out_lock = threading.Lock()


def emit(obj):
    with _out_lock:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()


def status(text):
    if SERVING:
        emit({"event": "status", "text": text})


SERVING = False


def settings():
    try:
        with open(CONFIG) as f:
            return json.load(f)
    except Exception:
        return {}


# ---------------------------------------------------------------- OCR
class Ocr:
    def __init__(self):
        self._m = None
        self._lock = threading.Lock()

    def load(self):
        with self._lock:
            if self._m is None:
                fake = os.environ.get("JPST_FAKE_OCR")
                if fake is not None:
                    self._m = lambda img: fake
                else:
                    status("Loading the text reader (OCR)...")
                    from manga_ocr import MangaOcr
                    self._m = MangaOcr(pretrained_model_name_or_path=OCR_MODEL)
            return self._m

    def read(self, path):
        m = self.load()
        from PIL import Image
        img = Image.open(path).convert("RGB")
        parts = split_lines(img)
        with self._lock:
            texts = [m(p) for p in parts]
        return "".join(t.strip() for t in texts if t.strip())


def split_lines(img):
    """manga-ocr reads one text block at a time and squeezes very wide images.
    For a wide selection with several horizontal lines, read line by line."""
    w, h = img.size
    if w < 1.6 * h:
        return [img]
    try:
        import numpy as np
    except ImportError:
        return [img]
    g = np.asarray(img.convert("L"), dtype=np.float32)
    bg = np.median(g)
    ink = np.abs(g - bg) > 60
    rows = ink.mean(axis=1) > 0.004
    spans, start = [], None
    for y, on in enumerate(rows):
        if on and start is None:
            start = y
        elif not on and start is not None:
            spans.append((start, y))
            start = None
    if start is not None:
        spans.append((start, h))
    spans = [s for s in spans if s[1] - s[0] >= max(6, h * 0.04)]
    if len(spans) < 2:
        return [img]
    # merge spans closer than a third of a line (accents, furigana)
    avg = sum(b - a for a, b in spans) / len(spans)
    merged = [list(spans[0])]
    for a, b in spans[1:]:
        if a - merged[-1][1] < avg * 0.3:
            merged[-1][1] = b
        else:
            merged.append([a, b])
    if len(merged) < 2:
        return [img]
    pad = int(avg * 0.25)
    return [img.crop((0, max(0, a - pad), w, min(h, b + pad))) for a, b in merged]


# ---------------------------------------------------------------- translation
class OfflineMT:
    def __init__(self):
        self._m = None
        self._name = None
        self._lock = threading.Lock()

    def load(self):
        with self._lock:
            if self._m is None:
                if os.environ.get("JPST_FAKE_MT") is not None:
                    self._m = "fake"
                    return self._m
                status("Loading the offline translator...")
                import torch
                from transformers import MarianMTModel, MarianTokenizer
                torch.set_num_threads(max(1, min(4, os.cpu_count() or 2)))
                name = settings().get("offline_model") or MT_MODEL_DEFAULT
                try:
                    tok = MarianTokenizer.from_pretrained(name)
                    model = MarianMTModel.from_pretrained(name)
                except Exception:
                    name = MT_MODEL_FALLBACK
                    tok = MarianTokenizer.from_pretrained(name)
                    model = MarianMTModel.from_pretrained(name)
                model.eval()
                self._m, self._name = (tok, model), name
                sys.stderr.write("translator model: %s\n" % name)
            return self._m

    def translate(self, text):
        m = self.load()
        if m == "fake":
            return os.environ["JPST_FAKE_MT"]
        tok, model = m
        import torch
        sents = split_sentences(text)
        sents = [mt_clean(x) for x in sents]
        longest = max(len(x) for x in sents)
        with self._lock, torch.inference_mode():
            batch = tok(sents, return_tensors="pt", padding=True, truncation=True, max_length=256)
            # Greedy decoding: with transformers 4.57 beam search makes this Marian model output
            # garbage ("HEY HEY THIS WAY WAY..."), while greedy gives clean English and is ~20x
            # faster (measured on the user's PC). Length cap + no repeats as a safety net.
            out = model.generate(**batch, num_beams=1, do_sample=False,
                                 max_new_tokens=min(256, 12 + 3 * longest), no_repeat_ngram_size=3)
        en = " ".join(tok.decode(o, skip_special_tokens=True).strip() for o in out)
        return tidy_english(en)


def mt_clean(s):
    """Manga-style text the translator wasn't trained on: drawn-out small vowels (なぁ),
    full-width !? and ellipses."""
    s = re.sub(r"([ぁ-ゖ])[ぁぃぅぇぉっー〜～]+(?=[。！？!?…」]|$)", r"\1", s)
    s = s.replace("！", "!").replace("？", "?").replace("…", "...").replace("‥", "..")
    s = re.sub(r"[!?]{2,}", lambda m: "?!" if "?" in m.group() else "!", s)
    if not re.search(r"[。.!?]$", s):
        s += "。"
    return s


def tidy_english(en):
    en = re.sub(r"\s+", " ", en).strip()
    if en and en[0].islower():
        en = en[0].upper() + en[1:]
    return re.sub(r"\bi\b", "I", en)


def split_sentences(text):
    parts = re.findall(r"[^。！？!?\n]+[。！？!?」』）)]*", text)
    parts = [p.strip() for p in parts if p.strip()]
    return parts or [text]


def claude_client(s):
    import anthropic
    key = s.get("claude_api_key") or os.environ.get("ANTHROPIC_API_KEY")
    return anthropic.Anthropic(api_key=key) if key else anthropic.Anthropic()


def claude_ask(s, system, prompt, max_tokens=16000):
    import anthropic
    client = claude_client(s)
    try:
        r = client.beta.messages.create(
            model=s.get("claude_model") or CLAUDE_MODEL_DEFAULT,
            max_tokens=max_tokens,
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
            output_config={"effort": "low"},
            system=system,
            messages=[{"role": "user", "content": prompt}],
        )
    except anthropic.AuthenticationError:
        raise RuntimeError("Claude rejected the API key. Check it in Settings.")
    except anthropic.RateLimitError:
        raise RuntimeError("Claude is rate limiting this key; try again in a minute.")
    except anthropic.APIStatusError as e:
        raise RuntimeError("Claude error %s: %s" % (e.status_code, getattr(e, "message", e)))
    except anthropic.APIConnectionError:
        raise RuntimeError("Couldn't reach Claude (no internet?).")
    if r.stop_reason == "refusal":
        raise RuntimeError("Claude declined this one.")
    return "".join(b.text for b in r.content if getattr(b, "type", "") == "text").strip()


CLAUDE_TRANSLATE = ("You translate Japanese text captured from a screen (anime, games, websites) into "
                    "natural English. The text came from OCR and may have small recognition errors; "
                    "fix obvious ones silently. Reply with only the English translation.")


def deepl_translate(s, text):
    key = s.get("deepl_api_key", "").strip()
    if not key:
        raise RuntimeError("Add your DeepL API key in Settings.")
    host = "api-free.deepl.com" if key.endswith(":fx") else "api.deepl.com"
    req = urllib.request.Request(
        "https://%s/v2/translate" % host,
        data=json.dumps({"text": [text], "source_lang": "JA", "target_lang": "EN-US"}).encode(),
        headers={"Authorization": "DeepL-Auth-Key " + key, "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.load(r)["translations"][0]["text"]


# ---------------------------------------------------------------- word breakdown
# Each request runs in its own thread, and the dictionary's SQLite connection (and MeCab)
# may only be used by the thread that opened it, so every thread gets its own.
_local = threading.local()
_dict_lock = threading.Lock()


def tagger():
    if getattr(_local, "tagger", None) is None:
        import fugashi
        _local.tagger = fugashi.Tagger()
    return _local.tagger


def jam():
    if getattr(_local, "jam", None) is None:
        from jamdict import Jamdict
        _local.jam = Jamdict()
    return _local.jam


# UniDic picks the formal reading for some everyday words; use the one people say.
READING_OVERRIDES = {"明日": "アシタ", "明後日": "アサッテ", "一昨日": "オトトイ", "昨日": "キノウ",
                     "今日": "キョウ", "今朝": "ケサ", "今年": "コトシ", "一人": "ヒトリ", "二人": "フタリ",
                     "大人": "オトナ", "一日": "イチニチ", "何処": "ドコ"}


def is_kanji(ch):
    return 0x4E00 <= ord(ch) <= 0x9FFF or 0x3400 <= ord(ch) <= 0x4DBF or ch == "々"


JM_POS = {"verb": ("verb",), "adverb": ("adverb",), "i-adjective": ("adjective (keiyoushi)",),
          "na-adjective": ("adjectival nouns",), "noun": ("noun",), "pronoun": ("pronoun",),
          "particle": ("particle",), "interjection": ("interjection",), "conjunction": ("conjunction",),
          "suffix": ("suffix",), "prefix": ("prefix",), "pre-noun word": ("pre-noun",),
          "ending (auxiliary)": ("auxiliary",)}
COMMON = ("ichi1", "news1", "spec1", "spec2", "gai1")


def gloss(lemma, surface, reading_hira, unidic_lemma="", pos=""):
    """Meanings for a word, most likely first.

    JMdict lists many words per spelling (いっぱい: 一敗 "one defeat" and 一杯 "full, a lot"),
    so pick the entry UniDic's analysis points at (its lemma is the kanji spelling, 一杯),
    then the one whose reading matches, then common words; and within it put the senses
    for this part of speech first (いっぱい as an adverb: "a lot", not "cupful")."""
    kana_only = all(0x3040 <= ord(c) <= 0x30FF for c in surface)
    with _dict_lock:
        try:
            entries, seen = [], set()
            for q in (unidic_lemma, lemma, surface):
                if not q or q in seen:
                    continue
                seen.add(q)
                for e in jam().lookup(q, strict_lookup=True).entries:
                    if all(e is not x for x in entries):
                        entries.append(e)
            if not entries:
                return []

            def score(e):
                forms = [k.text for k in e.kanji_forms] + [k.text for k in e.kana_forms]
                sc = 0
                if unidic_lemma and unidic_lemma in forms:
                    sc += 100
                if any(kata_to_hira(k.text) == reading_hira for k in e.kana_forms):
                    sc += 40
                if surface in forms:
                    sc += 20
                if any(p in COMMON for k in list(e.kanji_forms) + list(e.kana_forms) for p in (k.pri or [])):
                    sc += 15
                return sc
            best = max(enumerate(entries), key=lambda ie: (score(ie[1]), -ie[0]))[1]

            want = JM_POS.get(pos, ())

            def sense_score(sense):
                sp = " ".join(sense.pos or [])
                sc = 2 if want and any(w in sp for w in want) else 0
                if kana_only and any("kana alone" in m for m in (sense.misc or [])):
                    sc += 1
                return sc
            ranked = sorted(enumerate(best.senses), key=lambda i_s: (-sense_score(i_s[1]), i_s[0]))
            senses = []
            for _, sense in ranked[:4]:
                gl = [str(g) for g in sense.gloss][:3]
                if gl:
                    senses.append(", ".join(gl))
            return senses
        except Exception:
            return []


def analyse(text):
    toks = []
    for w in tagger()(text):
        f = w.feature
        pos1 = f.pos1 or ""
        if pos1 in ("補助記号", "空白", "記号"):
            toks.append({"surface": w.surface, "punct": True, "romaji": kana_to_romaji(w.surface)})
            continue
        kana = getattr(f, "kana", None) or getattr(f, "pron", None) or ""
        if not kana or kana == "*":
            kana = w.surface
        kana = READING_OVERRIDES.get(w.surface, kana)
        is_kata = all(0x30A0 <= ord(c) <= 0x30FF for c in w.surface)
        reading = kana if is_kata else kata_to_hira(kana)
        lemma = (f.lemma or w.surface)
        lemma = lemma.split("-")[0] if lemma else w.surface  # UniDic: カタカナ-English
        orth = getattr(f, "orthBase", None) or lemma
        if orth in ("*", ""):
            orth = lemma
        cform = f.cForm if f.cForm not in (None, "*") else ""
        note = ""
        if pos1 == "助詞":
            if w.surface in ("て", "で") and f.pos2 == "接続助詞":
                note = notes.PARTICLES["て"]
            else:
                note = notes.PARTICLES.get(w.surface, "")
        elif pos1 == "助動詞" or (pos1 == "動詞" and f.pos2 == "非自立可能"):
            note = notes.AUX.get(orth, notes.AUX.get(lemma, "")) if pos1 == "助動詞" else ""
        form = ""
        if cform:
            form = notes.FORMS.get(cform.split("-")[0], cform)
        t = {
            "surface": w.surface,
            "reading": reading,
            "romaji": word_romaji(kana, pos1, w.surface),
            "pos": notes.POS.get(pos1, pos1),
            "lemma": orth,
            "form": form if orth != w.surface else "",
            "note": note,
            "kanji": [c for c in w.surface if is_kanji(c)],
            "_lemma_raw": lemma,
            "_pos1": pos1,
            "_pos2": f.pos2 or "",
        }
        toks.append(t)
    # a word ending in small っ (しまっ+た): show the doubled consonant (shimat)
    for i, t in enumerate(toks[:-1]):
        nxt = toks[i + 1]
        if not t.get("punct") and not nxt.get("punct") and t["reading"][-1:] in ("っ", "ッ"):
            tail = kana_to_romaji(nxt["reading"])
            both = kana_to_romaji(t["reading"] + nxt["reading"])
            if both.endswith(tail):
                t["romaji"] = both[:len(both) - len(tail)]
    # helper verbs after a te-form (ている, てしまう, てください...)
    for i, t in enumerate(toks):
        if t.get("punct") or t["_pos1"] != "動詞" or i == 0:
            continue
        prev = toks[i - 1]
        if not prev.get("punct") and prev["surface"] in ("て", "で") and t["_pos2"] == "非自立可能":
            t["note"] = notes.AUX.get(t["lemma"], notes.AUX.get(t["_lemma_raw"], ""))
    for t in toks:
        if not t.get("punct"):
            content = t["_pos1"] not in ("助詞", "助動詞")
            t["meaning"] = gloss(t["lemma"], t["surface"], kata_to_hira(t["reading"]), t["_lemma_raw"], t["pos"]) if content else []
            if not t["note"] and t["_pos1"] in ("助詞", "助動詞"):
                t["meaning"] = gloss(t["lemma"], t["surface"], kata_to_hira(t["reading"]), t["_lemma_raw"], t["pos"])
        for k in ("_lemma_raw", "_pos1", "_pos2"):
            t.pop(k, None)
    return toks


NOT_GLUED = ("だ", "です", "でしょう", "だろう", "らしい", "みたい", "ようだ", "そうだ")


def romaji_line(toks):
    """Romaji for the whole line, with endings glued onto their word (tabeteshimatta ->
    tabete shimatta) and small っ carried across token boundaries."""
    groups = []  # [kana, forced_romaji_or_None, trailing_punct]
    prev = None
    for t in toks:
        if t.get("punct"):
            if groups:
                groups[-1][2] += t["romaji"].strip()
            prev = t
            continue
        kana = t["reading"]
        forced = t["romaji"] if t["pos"] == "particle" and t["surface"] in ("は", "へ", "を") else None
        after_pred = prev is not None and not prev.get("punct") and prev["pos"] in (
            "verb", "i-adjective", "ending (auxiliary)")
        glue = groups and not groups[-1][2] and (
            (t["pos"] == "ending (auxiliary)" and t["lemma"] not in NOT_GLUED)
            or t["pos"] == "suffix"
            or (t["pos"] == "particle" and t["surface"] in ("て", "で", "ば", "たら", "ちゃ", "じゃ") and after_pred)
            or (prev is not None and prev.get("pos") == "prefix"))
        if glue and forced is None and groups[-1][1] is None:
            groups[-1][0] += kana
        else:
            groups.append([kana, forced, ""])
        prev = t
    return " ".join((f if f is not None else kana_to_romaji(k)) + p for k, f, p in groups).strip()


def reading_line(toks):
    return "".join(t["surface"] if t.get("punct") else t["reading"] for t in toks)


def kanji_info(ch):
    with _dict_lock:
        try:
            res = jam().lookup(ch, strict_lookup=True)
            if not res.chars:
                return None
            c = res.chars[0]
            on, kun = [], []
            for g in c.rm_groups:
                for r in g.readings:
                    if r.r_type == "ja_on":
                        on.append(r.value)
                    elif r.r_type == "ja_kun":
                        kun.append(r.value)
            meanings = c.meanings(english_only=True)
            words = []
            if os.environ.get("JPST_NO_EXAMPLES") is None:
                try:
                    found = []
                    for e in jam().lookup(ch + "%").entries:
                        kf = next((k for k in e.kanji_forms if k.text.startswith(ch)), None)
                        if not kf or not e.kana_forms or not e.senses or len(kf.text) < 2:
                            continue
                        common = any(p in ("ichi1", "news1", "spec1") for p in (kf.pri or []))
                        found.append((not common, len(kf.text), kf.text, e))
                    found.sort(key=lambda x: x[:3])
                    for _, _, text, e in found[:5]:
                        words.append({"word": text, "reading": e.kana_forms[0].text,
                                      "meaning": ", ".join(str(g) for g in e.senses[0].gloss[:2])})
                except Exception:
                    pass
            try:
                jlpt = {4: "N5/N4", 3: "N3", 2: "N2", 1: "N1"}.get(int(c.jlpt or 0), "")
            except ValueError:
                jlpt = ""
            return {"char": ch, "meanings": meanings, "on": on, "kun": kun,
                    "strokes": c.stroke_count, "grade": c.grade, "jlpt": jlpt, "words": words}
        except Exception:
            return None


def culture(toks, text):
    seen, out = set(), []
    for t in toks:
        if t.get("punct"):
            continue
        for k in (t["surface"], t["lemma"]):
            n = notes.CULTURE.get(k)
            if n and n not in seen:
                seen.add(n)
                out.append(n)
                break
    for k, n in notes.CULTURE.items():
        if len(k) >= 3 and k in text and n not in seen:
            seen.add(n)
            out.append(n)
    p = notes.politeness_note([t.get("lemma") for t in toks if not t.get("punct")])
    if p:
        out.insert(0, p)
    return out


# ---------------------------------------------------------------- main
OCR = Ocr()
MT = OfflineMT()


def do_translate(req):
    s = settings()
    jp = req.get("text") or OCR.read(req["image"])
    jp = jp.replace("．．．", "…").strip()
    if not jp:
        return {"jp": "", "en": "", "romaji": "", "reading": "", "tokens": [], "kanji": [], "culture": []}
    toks = analyse(jp)
    engine = s.get("engine", "offline")
    en, used = "", engine
    try:
        if engine == "claude":
            en = claude_ask(s, CLAUDE_TRANSLATE, jp, max_tokens=4000)
        elif engine == "deepl":
            en = deepl_translate(s, jp)
        else:
            en = MT.translate(jp)
    except Exception as e:
        if engine == "offline":
            raise
        status("%s failed (%s); using the offline translator." % (engine.title(), e))
        en, used = MT.translate(jp), "offline"
    kanji = []
    for t in toks:
        for c in t.get("kanji", []):
            if c not in kanji:
                kanji.append(c)
    return {"jp": jp, "en": en, "engine": used, "romaji": romaji_line(toks), "reading": reading_line(toks),
            "tokens": toks, "kanji": kanji, "culture": culture(toks, jp)}


EXPLAIN_SYSTEM = ("You are a blunt, accurate Japanese tutor for an English-speaking beginner who is "
                  "moving to Okinawa and watches anime. No praise, no filler. Short plain sentences. "
                  "Use romaji in brackets after any Japanese you quote.")


def handle(req):
    cmd = req.get("cmd")
    if cmd == "translate":
        return do_translate(req)
    if cmd == "kanji":
        return {"info": kanji_info(req["char"])}
    if cmd == "ask":
        kind = req.get("kind", "grammar")
        text = req["text"]
        if kind == "culture":
            prompt = ("Line from my screen: %s\nGive the cultural context a learner should know: politeness "
                      "level and who talks like this, references, customs, and whether it would sound natural "
                      "in Okinawa. Under 150 words." % text)
        else:
            prompt = ("Line from my screen: %s\nBreak down the grammar piece by piece: each particle, verb "
                      "form and ending and what it does. Then the literal meaning. Under 200 words." % text)
        return {"text": claude_ask(settings(), EXPLAIN_SYSTEM, prompt)}
    if cmd == "warmup":
        tagger()
        jam()
        OCR.load()
        if settings().get("engine", "offline") == "offline":
            MT.load()
        status("Ready")
        return {"ready": True}
    if cmd == "ping":
        return {"pong": True}
    raise RuntimeError("unknown command %r" % cmd)


def serve():
    global SERVING
    SERVING = True
    def run(req):
        try:
            res = handle(req)
            res.update({"id": req.get("id"), "ok": True})
        except Exception as e:
            traceback.print_exc(file=sys.stderr)
            res = {"id": req.get("id"), "ok": False, "error": str(e) or e.__class__.__name__}
        emit(res)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError:
            continue
        if req.get("cmd") == "quit":
            break
        threading.Thread(target=run, args=(req,), daemon=True).start()


def download():
    """Fetch the offline models now (with progress bars) so the first capture is quick."""
    from huggingface_hub import snapshot_download
    print("     Text reader (OCR): %s, about 450 MB" % OCR_MODEL, flush=True)
    snapshot_download(OCR_MODEL)
    mt = settings().get("offline_model") or MT_MODEL_DEFAULT
    print("     Translator: %s, about 300 MB" % mt, flush=True)
    try:
        snapshot_download(mt)
    except Exception as e:
        print("     (%s unavailable: %s; using %s)" % (mt, e, MT_MODEL_FALLBACK), flush=True)
        snapshot_download(MT_MODEL_FALLBACK)
    print("     Preparing the dictionary...", flush=True)
    jam().lookup("日本")
    tagger()
    print("     Checking the models load...", flush=True)
    OCR.load()
    MT.load()
    print("     OK", flush=True)


if __name__ == "__main__":
    if "--download" in sys.argv:
        try:
            download()
        except Exception as e:
            print("     Download failed: %s" % (str(e).splitlines() or [e.__class__.__name__])[0], flush=True)
            sys.exit(1)
    elif "--test" in sys.argv:
        r = do_translate({"image": sys.argv[sys.argv.index("--test") + 1]})
        print(json.dumps(r, ensure_ascii=False, indent=1))
    elif "--text" in sys.argv:
        r = do_translate({"text": sys.argv[sys.argv.index("--text") + 1]})
        print(json.dumps(r, ensure_ascii=False, indent=1))
    else:
        serve()
