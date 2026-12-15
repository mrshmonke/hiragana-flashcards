#!/usr/bin/env python3
"""Build the dictionary files the iPhone app's Translate tab uses (docs/translate/data/).

Same source as the Linux app: the JMdict + KANJIDIC2 database that ships in the
jamdict-data package (pip download jamdict-data, then unxz jamdict_data/jamdict.db.xz).

  python3 make_web_dict.py /path/to/jamdict.db

Writes:
  jmdict.json    every JMdict entry: kanji spellings, kana spellings, common flag + 2 * frequency
                 (0-100, from the priority tags), senses
                 (part-of-speech and usage tags as indexes into shared tables, up to 3 glosses)
  ../notes.js    the grammar and culture notes from notes.py
  kanjidic.json  every KANJIDIC2 character: meanings, on/kun readings, strokes, grade, JLPT,
                 and up to 5 common example words (most used first)
"""
import json
import os
import sqlite3
import sys
from collections import defaultdict

COMMON = {"ichi1", "news1", "spec1", "spec2", "gai1"}
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "docs", "translate", "data")


def main(db_path):
    c = sqlite3.connect(db_path)
    os.makedirs(OUT, exist_ok=True)

    kanji = defaultdict(list)    # idseq -> [(id, text)]
    kana = defaultdict(list)
    common = set()
    freq = defaultdict(int)      # idseq -> 0..100, how often the word is used (JMdict priority tags)
    weight = {"ichi1": 30, "news1": 15, "spec1": 15, "spec2": 8, "gai1": 15, "ichi2": 8, "news2": 5}

    def bump(idseq, pri):
        v = weight.get(pri, 0)
        if pri.startswith("nf") and pri[2:].isdigit():
            v = (49 - int(pri[2:])) * 40 // 48
        freq[idseq] = min(100, freq[idseq] + v)
    kanji_common = set()         # kanji forms (text) that are common, for example words
    for kid, idseq, text in c.execute("select ID, idseq, text from Kanji order by ID"):
        kanji[idseq].append(text)
    for kid, idseq, text in c.execute("select ID, idseq, text from Kana order by ID"):
        kana[idseq].append(text)
    for idseq, text, pri in c.execute(
            "select k.idseq, k.text, p.text from KJP p join Kanji k on k.ID = p.kid"):
        bump(idseq, pri)
        if pri in COMMON:
            common.add(idseq)
            kanji_common.add((idseq, text))
    for idseq, pri in c.execute("select k.idseq, p.text from KNP p join Kana k on k.ID = p.kid"):
        bump(idseq, pri)
        if pri in COMMON:
            common.add(idseq)

    tables = {"pos": {}, "misc": {}}

    def tag(kind, text):
        t = tables[kind]
        if text not in t:
            t[text] = len(t)
        return t[text]

    senses = defaultdict(list)   # idseq -> [sid]
    for sid, idseq in c.execute("select ID, idseq from Sense order by ID"):
        senses[idseq].append(sid)
    pos = defaultdict(list)
    misc = defaultdict(list)
    gloss = defaultdict(list)
    for sid, text in c.execute("select sid, text from pos order by rowid"):
        pos[sid].append(tag("pos", text))
    for sid, text in c.execute("select sid, text from misc order by rowid"):
        misc[sid].append(tag("misc", text))
    for sid, text in c.execute("select sid, text from SenseGloss where lang = 'eng' order by rowid"):
        if len(gloss[sid]) < 3:
            gloss[sid].append(text)

    entries = []
    first_gloss = {}
    for (idseq,) in c.execute("select idseq from Entry order by idseq"):
        ss = []
        # JMdict: a sense with no part of speech keeps the previous sense's
        last_pos = []
        for sid in senses[idseq]:
            p = pos[sid] or last_pos
            last_pos = p
            if gloss[sid]:
                ss.append([p, misc[sid], gloss[sid]])
        if not ss or not kana[idseq]:
            continue
        entries.append([kanji[idseq], kana[idseq], (1 if idseq in common else 0) + 2 * freq[idseq], ss])
        first_gloss[idseq] = ", ".join(ss[0][2][:2])

    def table(kind):
        t = tables[kind]
        return [k for k, _ in sorted(t.items(), key=lambda kv: kv[1])]

    with open(os.path.join(OUT, "jmdict.json"), "w") as f:
        json.dump({"pos": table("pos"), "misc": table("misc"), "e": entries},
                  f, ensure_ascii=False, separators=(",", ":"))

    # ---- kanji
    examples = defaultdict(list)
    for idseq, text in kanji_common:
        if len(text) >= 2 and idseq in first_gloss:
            examples[text[0]].append((-freq[idseq], len(text), text, idseq))
    chars = {}
    for cid, lit, strokes, grade, jlpt in c.execute(
            "select ID, literal, stroke_count, grade, jlpt from character"):
        chars[cid] = {"m": [], "on": [], "kun": [], "s": strokes or 0,
                      "g": int(grade) if grade and grade.isdigit() else 0,
                      "j": {"4": "N5/N4", "3": "N3", "2": "N2", "1": "N1"}.get(str(jlpt or ""), ""),
                      "lit": lit}
    groups = dict(c.execute("select ID, cid from rm_group"))
    for gid, rtype, value in c.execute("select gid, r_type, value from reading order by rowid"):
        ch = chars.get(groups.get(gid))
        if ch is not None and rtype in ("ja_on", "ja_kun"):
            ch["on" if rtype == "ja_on" else "kun"].append(value)
    for gid, value, lang in c.execute("select gid, value, m_lang from meaning order by rowid"):
        ch = chars.get(groups.get(gid))
        if ch is not None and (lang or "en") in ("", "en"):
            ch["m"].append(value)
    out = {}
    for ch in chars.values():
        lit = ch.pop("lit")
        ex = sorted(examples.get(lit, []))[:5]
        reading = {}
        for _, _, text, idseq in ex:
            reading[text] = kana[idseq][0]
        ch["w"] = [[text, reading[text], first_gloss[idseq]] for _, _, text, idseq in ex]
        out[lit] = ch
    with open(os.path.join(OUT, "kanjidic.json"), "w") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    for n in ("jmdict.json", "kanjidic.json"):
        print(n, os.path.getsize(os.path.join(OUT, n)) // 1024, "KB")
    write_notes()


def write_notes():
    """notes.py (grammar and culture notes) as an ES module for the web app."""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import notes
    js = ["// Generated from screen-translate/notes.py by make_web_dict.py. Edit notes.py, then rerun."]
    for name in ("POS", "FORMS", "PARTICLES", "AUX", "CULTURE"):
        js.append("export const %s = %s;" % (name, json.dumps(getattr(notes, name), ensure_ascii=False, indent=1)))
    with open(os.path.join(OUT, "..", "notes.js"), "w") as f:
        f.write("\n".join(js) + "\n")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "jamdict.db")
