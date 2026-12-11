// Kanji tab, shared by the Linux app and the iPhone app. Both pages use the
// same element ids (kj...); the Linux page also has a "Show answer" button.
import { db, save, grade, pickNext, countDue, MASTERED_BOX } from "./store.js";
import { KANJI, KANJI_GROUPS } from "./kanji.js";
import { toRomaji } from "./kana.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const BY_CHAR = Object.fromEntries(KANJI.map((x) => [x.k, x]));

const masteryClass = (k) => {
  const it = db.items["kanji:" + k];
  return !it ? "" : it.box >= MASTERED_BOX ? "b4" : it.box >= 2 ? "b2" : "b1";
};

// Grid of kanji with their meanings, coloured by how well they're sticking.
export function kanjiGridHTML(groupNames, withMastery) {
  return KANJI_GROUPS.filter((g) => !groupNames || groupNames.includes(g.name)).map((g) =>
    `<div class="chart-title">${esc(g.name)}</div><div class="kgrid">${g.list.map((x) =>
      `<button class="kcell ${withMastery ? masteryClass(x.k) : ""}" data-kanji="${x.k}"><span class="k">${x.k}</span><span class="m">${esc(x.en.split(/[;,]/)[0])}</span></button>`
    ).join("")}</div>`).join("");
}

export function kanjiSolid() {
  return { solid: KANJI.filter((x) => (db.items["kanji:" + x.k]?.box || 0) >= MASTERED_BOX).length, total: KANJI.length };
}

// Romaji for a reading like "ひと(つ)" or "ジュウ".
const romaji = (r) => r.replace(/[^()]+/g, (part) => toRomaji(part) || part);
const hira = (s) => s.replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
const noMarks = (s) => s.normalize("NFD").replace(/[\u3099\u309a]/g, "").normalize("NFC");
const TYPE = { on: "Chinese-style reading", kun: "Japanese reading" };
const WHEN = { on: "mostly used when kanji join up into longer words", kun: "mostly used when the kanji stands alone or has hiragana after it" };

function readings(x) {
  const list = [];
  for (const type of ["on", "kun"]) for (const r of (x[type] || "").split("、").filter(Boolean)) list.push({ type, r });
  return list;
}
// Which reading an example word uses: the longest one found in its kana.
// Sound changes are allowed (ひゃく → びゃく, がく → がっ).
export function usedReading(x, e) {
  const target = noMarks(e.r);
  let best = null;
  for (const rd of readings(x)) {
    const stem = hira(rd.r.replace(/\(.*\)/, ""));
    for (const f of [stem, stem.replace(/[くつちき]$/, "っ")]) {
      if (f && target.includes(noMarks(f)) && (!best || f.length > best.len)) best = { ...rd, len: f.length };
    }
  }
  return best;
}

const EXPLAIN = `Most kanji have more than one reading (way to pronounce them), because Japan borrowed its writing from China. The <b>Chinese-style reading</b> (on'yomi) copies the old Chinese sound and is written in katakana. The <b>Japanese reading</b> (kun'yomi) is the native Japanese word and is written in hiragana. Don't try to memorise every reading: learn them through the example words, and the tag on each example shows which one it uses.`;

const section = (title, note) => `<div class="ksec">${title}${note ? ` <span class="ksec-note">${note}</span>` : ""}</div>`;

// Meaning, readings and example words for one kanji, each under a plain-English heading.
export function kanjiDetailHTML(x, withKanji) {
  const groups = ["on", "kun"].filter((t) => x[t]).map((t) =>
    `<div class="kread ${t}"><div><span class="rm">${esc(x[t].split("、").map(romaji).join(", "))}</span> <span class="jp">${esc(x[t])}</span></div>`
    + `<div class="kwhen"><span class="lbl">${TYPE[t]}</span> ${WHEN[t]}</div></div>`
  ).join("");
  // Explain the brackets in readings like ここの(つ): that part is hiragana written after the kanji.
  const ok = (x.kun || "").split("、").find((r) => r.includes("("));
  const okNote = ok ? `<p class="knote">The part in ( ) is written in hiragana after the kanji: ${esc(x.k + ok.replace(/.*\((.*)\).*/, "$1"))} is read <i>${esc(romaji(ok).replace(/[()]/g, ""))}</i>.</p>` : "";
  const several = x.ex.length > 1 ? "words" : "word";
  return (withKanji ? section("Kanji") + `<div class="kanji-mid">${x.k}</div>` : section("Meaning") + `<div class="kmean">${esc(x.en)}</div>`)
    + section("How to say it")
    + `<div class="kreads">${groups}${okNote}<button class="khelp" type="button">Why are there two kinds?</button><p class="kexplain hidden">${EXPLAIN}</p></div>`
    + section(`Example ${several}`, `tap to hear · the tag shows how ${x.k} is read in that word`)
    + `<div class="kex">${x.ex.map((e) => {
      const u = usedReading(x, e);
      const tag = u ? `<span class="kuse ${u.type}" title="${TYPE[u.type]}">${x.k} = ${esc(romaji(u.r.replace(/\(.*\)/, "")))}</span>` : `<span class="kuse" title="This word doesn't follow either reading">special reading</span>`;
      return `<button class="kexw" data-say="${esc(e.r)}"><span class="jp w">${esc(e.w)}</span> <span class="rr"><span class="jp r">${esc(e.r)}</span> <i>${esc(toRomaji(e.r) || "")}</i></span> <span class="en">${esc(e.en)}</span>${tag}</button>`;
    }).join("")}</div>`;
}

export function initKanji({ S, say, isActive = () => true, autoSay = () => false }) {
  S.kanjiSets ||= [KANJI_GROUPS[0].name];
  S.kanjiDir ||= "kanji";
  let cur = null, revealed = false;

  const ids = () => KANJI.filter((x) => S.kanjiSets.includes(x.group)).map((x) => "kanji:" + x.k);

  function next() {
    const all = ids();
    $("kjInfo").textContent = `${all.length} kanji in your sets · ${countDue(all)} due for review · ${all.filter((i) => !db.items[i]).length} not seen yet`;
    revealed = false;
    $("kjBack").classList.add("hidden");
    $("kjBack").innerHTML = "";
    $("kjReveal")?.classList.remove("hidden");
    $("kjHint")?.classList.remove("hidden");
    $("kjMiss").classList.add("hidden"); $("kjKnew").classList.add("hidden");
    const id = pickNext(all, cur ? "kanji:" + cur.k : null);
    cur = id ? BY_CHAR[id.slice(6)] : null;
    if (!cur) { $("kjFront").textContent = ""; return; }
    const kanjiFirst = S.kanjiDir !== "meaning";
    $("kjFront").className = kanjiFirst ? "kanji-big" : "word en";
    $("kjFront").textContent = kanjiFirst ? cur.k : cur.en;
  }
  function reveal() {
    if (!cur || revealed) return;
    revealed = true;
    $("kjBack").innerHTML = kanjiDetailHTML(cur, S.kanjiDir === "meaning");
    $("kjBack").classList.remove("hidden");
    $("kjReveal")?.classList.add("hidden");
    $("kjHint")?.classList.add("hidden");
    $("kjMiss").classList.remove("hidden"); $("kjKnew").classList.remove("hidden");
    if (autoSay()) say(cur.ex[0].r);
  }
  function answer(ok) { if (!cur || !revealed) return; grade("kanji:" + cur.k, ok); next(); }

  function renderPicker() {
    const p = $("kjPicker");
    p.innerHTML = "";
    for (const g of KANJI_GROUPS) {
      const c = document.createElement("button");
      c.className = "chip" + (S.kanjiSets.includes(g.name) ? " on" : "");
      c.innerHTML = `${esc(g.name)} <span class="jp">${g.list.slice(0, 5).map((x) => x.k).join("")}${g.list.length > 5 ? "…" : ""}</span>`;
      c.onclick = () => {
        const on = S.kanjiSets.includes(g.name);
        if (on && S.kanjiSets.length === 1) return;
        S.kanjiSets = on ? S.kanjiSets.filter((n) => n !== g.name) : [...S.kanjiSets, g.name];
        save(); renderPicker(); cur = null; next();
        if (!$("kjList").classList.contains("hidden")) $("kjList").innerHTML = kanjiGridHTML(S.kanjiSets, true);
      };
      p.appendChild(c);
    }
  }

  $("kjDir").value = S.kanjiDir;
  $("kjDir").onchange = () => { S.kanjiDir = $("kjDir").value; save(); cur = null; next(); };
  $("kjPick").onclick = () => {
    const hidden = $("kjPicker").classList.toggle("hidden");
    $("kjPick").textContent = hidden ? "Kanji sets…" : "Done";
    renderPicker();
  };
  $("kjListBtn").onclick = () => {
    const l = $("kjList");
    l.classList.toggle("hidden");
    l.innerHTML = kanjiGridHTML(S.kanjiSets, true);
    $("kjListBtn").textContent = l.classList.contains("hidden") ? "List" : "Hide list";
  };
  // Tap a kanji in the list to see its readings and examples.
  // Works in any grid from kanjiGridHTML (the list here and the Progress tab).
  document.addEventListener("click", (e) => {
    const b = e.target.closest(".kcell[data-kanji]");
    if (!b) return;
    const open = b.parentElement.nextElementSibling;
    const host = b.parentElement.parentElement;
    const same = open?.classList.contains("kopen") && open.dataset.k === b.dataset.kanji;
    host.querySelectorAll(".kopen").forEach((x) => x.remove());
    if (same) return;
    const d = document.createElement("div");
    d.className = "kopen back"; d.dataset.k = b.dataset.kanji;
    d.innerHTML = kanjiDetailHTML(BY_CHAR[b.dataset.kanji], true);
    b.parentElement.after(d);
  });
  document.addEventListener("click", (e) => {
    const h = e.target.closest(".khelp");
    if (h) { e.stopPropagation(); h.nextElementSibling.classList.toggle("hidden"); return; }
    const b = e.target.closest(".kexw[data-say]");
    if (b) { e.stopPropagation(); say(b.dataset.say); }
  }, true);
  $("kjReveal") && ($("kjReveal").onclick = reveal);
  $("kjCard").addEventListener("click", (e) => { if (!e.target.closest("button")) reveal(); });
  $("kjKnew").onclick = () => answer(true);
  $("kjMiss").onclick = () => answer(false);
  $("kjSay").onclick = () => cur && say(cur.ex[0].r);
  document.addEventListener("keydown", (e) => {
    if (!isActive() || e.target.matches("input, textarea, select")) return;
    if (e.key === " ") { e.preventDefault(); reveal(); }
    else if (e.key === "ArrowRight" || e.key === "1") answer(true);
    else if (e.key === "ArrowLeft" || e.key === "2") answer(false);
  });
  // Swipe after revealing: right = knew it, left = missed it.
  let sx = null, sy = null;
  $("kjCard").addEventListener("touchstart", (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  $("kjCard").addEventListener("touchend", (e) => {
    if (sx == null || !revealed) return;
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
    sx = null;
    if (Math.abs(dx) > 70 && Math.abs(dx) > 2 * Math.abs(dy)) answer(dx > 0);
  });

  return { show() { if (!cur) next(); } };
}
