// Translate tab: pick a screenshot or photo, drag a box around Japanese text, and get
// romaji, English, a word-by-word breakdown (meaning in this sentence first), kanji and
// culture notes, the same as the Linux Screen Translate app. Runs on the phone.
import * as T from "../translate/engine.js";
import { gradeText } from "../translate/analyse.js";
import { kanaToRomaji } from "../translate/romaji.js";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const HISTORY_KEY = "jp-translate-history-v1";
const TABS = [["romaji", "Romaji"], ["english", "English"], ["grammar", "Grammar"], ["kanji", "Kanji"], ["culture", "Culture"]];
const MODEL_MB = 251;

export function mountTranslate(root, settingsRoot, { S, save, say }) {
  S.translateEngine ??= "offline";
  S.translateModel ??= "claude-opus-5-5";
  S.translateTab ??= "romaji";

  root.innerHTML = `
    <div id="trModels" class="banner hidden"></div>
    <div class="bar tr-actions">
      <label class="button primary" id="trPickLabel">Choose screenshot<input type="file" id="trFile" accept="image/*" hidden></label>
      <button id="trPaste" class="ghost">Paste</button>
      <button id="trTypeBtn" class="ghost">Type</button>
    </div>
    <form id="trTypeForm" class="tr-type hidden" autocomplete="off">
      <textarea id="trTypeText" rows="2" lang="ja" placeholder="Paste or type Japanese"></textarea>
      <button class="primary" type="submit">Translate</button>
    </form>
    <div id="trStage" class="tr-stage hidden">
      <canvas id="trCanvas"></canvas>
      <div id="trHint" class="tr-hint">Drag a box around the Japanese. Pinch to zoom.</div>
    </div>
    <div id="trStatus" class="info"></div>
    <div id="trResult" class="card tr-result hidden"></div>
    <h3 id="trRecentH" class="hidden">Recent</h3>
    <div id="trRecent" class="list"></div>
    <p id="trEmpty" class="muted small">Take a screenshot (side button + volume up), then tap <b>Choose screenshot</b> and pick it from your photos. Drag a box over a speech bubble or a line of text. You can also copy an image or text and tap <b>Paste</b>.</p>`;

  settingsRoot.innerHTML = `
    <h3>Translate</h3>
    <p class="muted small">Reading and translating run on this phone with the same models as the Linux app (manga-ocr and FuguMT, about ${MODEL_MB} MB, downloaded once). The dictionary is JMdict.</p>
    <div class="row"><span id="trModelState" class="muted small"></span></div>
    <div class="row"><button id="trDownload">Download models</button><button id="trDelete" class="ghost">Remove models</button></div>
    <label class="radio"><input type="radio" name="trEngine" value="offline"> <span><b>Offline</b>: free, private, works without signal.</span></label>
    <label class="radio"><input type="radio" name="trEngine" value="claude"> <span><b>Claude</b>: more natural English, especially for slang. Needs internet and your own API key (paid per use). Falls back to offline if it fails.</span></label>
    <div id="trClaudeBox">
      <label class="field">API key <input id="trKey" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="sk-ant-..."></label>
      <label class="field">Model <select id="trModel">
        <option value="claude-opus-5-5">Claude Opus 5.5 (best)</option>
        <option value="claude-sonnet-5-5">Claude Sonnet 5.5 (cheaper)</option>
        <option value="claude-haiku-5-5">Claude Haiku 5.5 (cheapest)</option>
      </select></label>
      <p class="muted small">With a key, the Grammar and Culture tabs also get an “Ask Claude” button. The key stays on this phone and is never put in progress exports.</p>
    </div>`;

  const $ = (id) => document.getElementById(id);
  const canvas = $("trCanvas");
  const ctx = canvas.getContext("2d");
  let img = null;        // the picked picture (ImageBitmap or HTMLImageElement)
  let view = null;       // { s, tx, ty }: picture -> canvas CSS pixels
  let box = null;        // selection in picture pixels {x, y, w, h}
  let busy = false;
  let result = null;
  let modelsReady = false;

  /* ---------------- models */
  async function refreshModels() {
    try {
      const st = await T.modelStatus();
      modelsReady = st.ocr && st.mt;
    } catch { modelsReady = false; }
    $("trModelState").textContent = modelsReady ? "Models downloaded: works offline." : `Models not downloaded yet (about ${MODEL_MB} MB).`;
    $("trDelete").classList.toggle("hidden", !modelsReady);
    $("trDownload").classList.toggle("hidden", modelsReady);
    const banner = $("trModels");
    if (!modelsReady && !busy) {
      banner.innerHTML = `<b>First time:</b> the reader and translator download once (about ${MODEL_MB} MB), then work offline. Best on Wi-Fi. <div class="row" style="margin-top:8px"><button id="trDlNow" class="primary">Download now</button></div>`;
      banner.classList.remove("hidden");
      $("trDlNow").onclick = download;
    } else if (modelsReady) banner.classList.add("hidden");
  }

  T.onEvent((m) => {
    if (m.event === "progress") {
      const pct = Math.min(100, Math.round((100 * m.done) / m.total));
      const text = `Downloading models: ${pct}% (${Math.round(m.done / 1e6)} of ${Math.round(m.total / 1e6)} MB)`;
      $("trStatus").innerHTML = `${text}<div class="tr-bar"><i style="width:${pct}%"></i></div>`;
      $("trModelState").textContent = text;
    } else if (m.event === "status") {
      $("trStatus").textContent = m.text;
    }
  });

  async function download() {
    if (busy) return;
    busy = true;
    $("trModels").classList.add("hidden");
    try {
      await T.downloadModels();
      $("trStatus").textContent = "Models ready.";
    } catch (e) {
      $("trStatus").textContent = e.message;
    }
    busy = false;
    refreshModels();
  }
  $("trDownload").onclick = download;
  $("trDelete").onclick = async () => {
    if (!confirm("Remove the downloaded models? They'll download again next time you translate.")) return;
    await T.deleteModels();
    refreshModels();
  };

  /* ---------------- settings */
  document.querySelectorAll('input[name="trEngine"]').forEach((r) => {
    r.checked = r.value === S.translateEngine;
    r.onchange = () => { S.translateEngine = r.value; save(); showClaude(); };
  });
  const showClaude = () => $("trClaudeBox").classList.toggle("hidden", S.translateEngine !== "claude" && !S.apiKey);
  $("trKey").value = S.apiKey || "";
  $("trKey").onchange = () => { S.apiKey = $("trKey").value.trim(); save(); showClaude(); };
  $("trModel").value = S.translateModel;
  $("trModel").onchange = () => { S.translateModel = $("trModel").value; save(); };
  showClaude();

  /* ---------------- picture + box */
  function sizeCanvas() {
    const w = $("trStage").clientWidth;
    const h = Math.round(Math.min(window.innerHeight * 0.62, w * 1.6));
    const dpr = window.devicePixelRatio || 1;
    canvas.style.height = h + "px";
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function fitView() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const s = Math.min(w / img.width, h / img.height);
    view = { s, tx: (w - img.width * s) / 2, ty: (h - img.height * s) / 2, min: s };
  }

  function draw() {
    if (!img) return;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    ctx.save();
    ctx.fillStyle = getComputedStyle(document.body).getPropertyValue("--line") || "#ddd";
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, view.tx, view.ty, img.width * view.s, img.height * view.s);
    if (box) {
      const x = view.tx + box.x * view.s, y = view.ty + box.y * view.s, bw = box.w * view.s, bh = box.h * view.s;
      ctx.fillStyle = "rgba(0,0,0,.35)";
      ctx.beginPath();
      ctx.rect(0, 0, w, h);
      ctx.rect(x, y, bw, bh);
      ctx.fill("evenodd");
      ctx.strokeStyle = "#e0584a";
      ctx.lineWidth = 2;
      ctx.strokeRect(x, y, bw, bh);
    }
    ctx.restore();
  }

  async function loadPicture(blob) {
    let pic;
    try {
      pic = await createImageBitmap(blob);
    } catch {
      pic = await new Promise((res, rej) => {
        const im = new Image();
        im.onload = () => res(im);
        im.onerror = () => rej(new Error("That file isn't a picture this phone can open."));
        im.src = URL.createObjectURL(blob);
      });
    }
    img = pic;
    box = null;
    $("trStage").classList.remove("hidden");
    $("trEmpty").classList.add("hidden");
    $("trHint").classList.remove("hidden");
    sizeCanvas();
    fitView();
    draw();
    $("trStage").scrollIntoView({ block: "start", behavior: "smooth" });
    T.preloadDictionary().catch(() => {});
    if (modelsReady) T.warmup(S.translateEngine !== "claude").catch(() => {});
  }

  const pointers = new Map();
  let drag = null;   // { x0, y0 } in picture pixels
  let pinch = null;  // { d, cx, cy, view }
  const toPic = (cx, cy) => ({ x: (cx - view.tx) / view.s, y: (cy - view.ty) / view.s });
  const local = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

  canvas.addEventListener("pointerdown", (e) => {
    if (!img) return;
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, local(e));
    if (pointers.size === 1) {
      const p = toPic(...Object.values(local(e)));
      drag = { x0: p.x, y0: p.y };
    } else if (pointers.size === 2) {
      drag = null;
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, view: { ...view } };
    }
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, local(e));
    if (pinch && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      const s = Math.max(pinch.view.min, Math.min(pinch.view.min * 12, (pinch.view.s * d) / pinch.d));
      // keep the picture point under the fingers' midpoint under it
      const px = (pinch.cx - pinch.view.tx) / pinch.view.s, py = (pinch.cy - pinch.view.ty) / pinch.view.s;
      view = { ...view, s, tx: cx - px * s, ty: cy - py * s };
      draw();
    } else if (drag) {
      const p = toPic(...Object.values(local(e)));
      const x = Math.max(0, Math.min(drag.x0, p.x)), y = Math.max(0, Math.min(drag.y0, p.y));
      const x2 = Math.min(img.width, Math.max(drag.x0, p.x)), y2 = Math.min(img.height, Math.max(drag.y0, p.y));
      box = { x, y, w: x2 - x, h: y2 - y };
      draw();
    }
  });
  const end = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (drag && pointers.size === 0) {
      drag = null;
      if (box && box.w * view.s > 12 && box.h * view.s > 12) {
        $("trHint").classList.add("hidden");
        go();
      } else {
        box = null;
        draw();
      }
    }
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  window.addEventListener("resize", () => { if (img && root.classList.contains("on")) { sizeCanvas(); fitView(); draw(); } });

  /* ---------------- run */
  async function go(text = null) {
    if (busy) return;
    busy = true;
    $("trModels").classList.add("hidden");
    $("trStatus").textContent = text ? "Translating..." : "Reading the text...";
    try {
      let jp = text;
      if (jp === null) {
        if (!modelsReady) $("trStatus").textContent = "Downloading models (first time only)...";
        jp = await T.readText(T.cropCanvas(img, box));
      }
      if (!jp) throw new Error("No Japanese text found in that box. Try a tighter box around the text.");
      const r = await T.translateText(jp, S, (msg) => ($("trStatus").textContent = msg));
      r.at = Date.now();
      showResult(r);
      addHistory(r);
      $("trStatus").textContent = "";
    } catch (e) {
      $("trStatus").textContent = e.message;
    }
    busy = false;
    if (!modelsReady) refreshModels();
  }

  /* ---------------- result */
  function showResult(r) {
    result = r;
    const el = $("trResult");
    el.classList.remove("hidden");
    el.innerHTML = `
      <div class="tr-jp" lang="ja">${esc(r.jp)}</div>
      <div class="row tr-tools">
        <button class="ghost say" id="trSay" aria-label="Hear it">🔊</button>
        <button class="ghost" id="trEdit">Fix text</button>
        <button class="ghost" id="trCopy">Copy</button>
      </div>
      <div class="tr-tabs" role="tablist">${TABS.map(([k, n]) => `<button data-k="${k}" class="chip">${n}</button>`).join("")}</div>
      <div id="trPage" class="tr-page"></div>`;
    $("trSay").onclick = () => say(r.jp);
    $("trCopy").onclick = async () => {
      try { await navigator.clipboard.writeText(`${r.jp}\n${r.romaji}\n${r.en}`); $("trCopy").textContent = "Copied"; } catch { /* ignore */ }
    };
    $("trEdit").onclick = () => {
      $("trTypeForm").classList.remove("hidden");
      $("trTypeText").value = r.jp;
      $("trTypeText").focus();
    };
    el.querySelector(".tr-tabs").onclick = (e) => {
      const b = e.target.closest("button");
      if (b) { S.translateTab = b.dataset.k; save(); page(b.dataset.k); }
    };
    page(S.translateTab);
    el.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  function page(k) {
    const r = result;
    document.querySelectorAll(".tr-tabs button").forEach((b) => b.classList.toggle("on", b.dataset.k === k));
    const p = $("trPage");
    if (k === "romaji") {
      p.innerHTML = `<div class="tr-romaji">${esc(r.romaji)}</div><div class="tr-reading" lang="ja">${esc(r.reading)}</div>`;
    } else if (k === "english") {
      const eng = r.engine === "claude" ? "Claude" : "Offline translator";
      p.innerHTML = `<div class="tr-en">${esc(r.en)}</div><div class="muted small">${eng}. Machine translation: check the Grammar tab for what each word means.</div>`;
    } else if (k === "grammar") {
      const toks = r.tokens.filter((t) => !t.punct);
      p.innerHTML = `<div class="muted small">Tap a word:</div>
        <div class="tr-chips">${toks.map((t, i) => `<button class="tr-chip" data-i="${i}"><span lang="ja">${esc(t.surface)}</span><small>${esc(t.romaji)}</small></button>`).join("")}</div>
        <div id="trWord" class="tr-detail"></div>${askButton("grammar", "Explain the whole sentence with Claude")}`;
      const show = (t, btn) => {
        p.querySelectorAll(".tr-chip").forEach((b) => b.classList.toggle("on", b === btn));
        const head = esc(t.surface) + (t.reading !== t.surface ? ` <span class="muted">(${esc(t.reading)})</span>` : "");
        let h = `<div class="tr-big" lang="ja">${head}</div><div class="muted small">${esc(t.romaji)} · ${esc(t.pos)}</div>`;
        if (t.lemma && t.lemma !== t.surface) h += `<div>Dictionary form: <span lang="ja">${esc(t.lemma)}</span>${t.form ? ` (this is the ${esc(t.form)})` : ""}</div>`;
        if (t.meaning?.length) {
          h += `<div class="tr-here"><b>Meaning here:</b> ${esc(t.meaning[0])}</div>`;
          if (t.meaning.length > 1) h += `<div class="muted small">Other meanings:</div><ol start="2" class="tr-other">${t.meaning.slice(1).map((m) => `<li>${esc(m)}</li>`).join("")}</ol>`;
        }
        if (t.note) h += `<div class="tr-note">${esc(t.note)}</div>`;
        if (!t.meaning?.length && !t.note) h += `<div class="muted">No dictionary entry (may be a name or an OCR slip).</div>`;
        $("trWord").innerHTML = h;
      };
      p.querySelector(".tr-chips").onclick = (e) => {
        const b = e.target.closest(".tr-chip");
        if (b) show(toks[+b.dataset.i], b);
      };
      const first = toks.findIndex((t) => t.meaning?.length || t.note);
      if (toks.length) show(toks[Math.max(0, first)], p.querySelectorAll(".tr-chip")[Math.max(0, first)]);
      wireAsk(p, "grammar");
    } else if (k === "kanji") {
      if (!r.kanji.length) { p.innerHTML = `<div class="muted">No kanji here, it's all kana.</div>`; return; }
      p.innerHTML = `<div class="tr-chips">${r.kanji.map((c) => `<button class="tr-chip kj" data-c="${esc(c)}" lang="ja">${esc(c)}</button>`).join("")}</div><div id="trKanji" class="tr-detail"></div>`;
      const show = async (ch, btn) => {
        p.querySelectorAll(".tr-chip").forEach((b) => b.classList.toggle("on", b === btn));
        const info = await T.kanjiInfo(ch).catch(() => null);
        const el = $("trKanji");
        if (!el) return;
        if (!info) { el.innerHTML = `${esc(ch)}: not in the kanji dictionary.`; return; }
        const bits = [info.strokes ? `${info.strokes} strokes` : "", gradeText(info.grade), info.jlpt ? `JLPT ${info.jlpt}` : ""].filter(Boolean);
        const rom = (s) => kanaToRomaji(s.replace(/[.-]/g, ""));
        let h = `<div class="tr-kanji-top"><span class="tr-kanji-big" lang="ja">${esc(ch)}</span><div><div class="tr-here">${esc(info.meanings.join(", ") || "?")}</div><div class="muted small">${esc(bits.join(" · "))}</div></div></div>`;
        if (info.on.length) h += `<div>On (Chinese) reading: <span lang="ja">${info.on.map((o) => `${esc(o)} (${esc(rom(o))})`).join(", ")}</span></div>`;
        if (info.kun.length) h += `<div>Kun (Japanese) reading: <span lang="ja">${info.kun.map((o) => `${esc(o)} (${esc(rom(o))})`).join(", ")}</span></div>`;
        const here = r.tokens.find((t) => t.surface?.includes(ch));
        if (here) h += `<div>Here: <span lang="ja">${esc(here.surface)} (${esc(here.reading)})</span>${here.meaning?.length ? " = " + esc(here.meaning[0]) : ""}</div>`;
        if (info.words.length) h += `<div class="tr-section">Common words</div>` + info.words.map((w) => `<div lang="ja">${esc(w.word)} <span class="muted">(${esc(w.reading)}, ${esc(kanaToRomaji(w.reading))})</span> ${esc(w.meaning)}</div>`).join("");
        el.innerHTML = h;
      };
      p.querySelector(".tr-chips").onclick = (e) => {
        const b = e.target.closest(".tr-chip");
        if (b) show(b.dataset.c, b);
      };
      show(r.kanji[0], p.querySelector(".tr-chip"));
    } else if (k === "culture") {
      p.innerHTML = (r.culture.length ? `<ul class="tr-culture">${r.culture.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : `<div class="muted">Nothing special flagged: everyday, neutral language.</div>`) + askButton("culture", "Ask Claude about the context");
      wireAsk(p, "culture");
    }
  }

  const askButton = (kind, label) => (S.apiKey ? `<button class="ghost tr-ask" data-kind="${kind}">${label}</button><div class="tr-askout"></div>` : "");
  function wireAsk(p, kind) {
    const b = p.querySelector(".tr-ask");
    if (!b) return;
    b.onclick = async () => {
      const out = p.querySelector(".tr-askout");
      b.disabled = true;
      out.textContent = "Asking Claude...";
      try { out.textContent = await T.explain(S, kind, result.jp); } catch (e) { out.textContent = e.message; }
      b.disabled = false;
    };
  }

  /* ---------------- history */
  const loadHistory = () => { try { return JSON.parse(localStorage.getItem(HISTORY_KEY)) || []; } catch { return []; } };
  function addHistory(r) {
    const h = loadHistory().filter((x) => x.jp !== r.jp);
    h.unshift(r);
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(h.slice(0, 30))); } catch { /* storage full: skip */ }
    renderHistory();
  }
  function renderHistory() {
    const h = loadHistory();
    $("trRecentH").classList.toggle("hidden", !h.length);
    $("trRecent").innerHTML = h.map((r, i) => `<button class="drow" data-i="${i}"><span class="jp" lang="ja">${esc(r.jp)}</span><span class="en">${esc(r.en)}</span></button>`).join("");
  }
  $("trRecent").onclick = (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    showResult(loadHistory()[+b.dataset.i]);
    $("trResult").scrollIntoView({ block: "start", behavior: "smooth" });
  };

  /* ---------------- inputs */
  $("trFile").onchange = async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    try { await loadPicture(f); } catch (err) { $("trStatus").textContent = err.message; }
  };
  $("trPaste").onclick = async () => {
    try {
      if (navigator.clipboard?.read) {
        for (const item of await navigator.clipboard.read()) {
          const type = item.types.find((t) => t.startsWith("image/"));
          if (type) return loadPicture(await item.getType(type));
          if (item.types.includes("text/plain")) {
            const text = (await (await item.getType("text/plain")).text()).trim();
            if (text) return go(text);
          }
        }
      } else {
        const text = (await navigator.clipboard.readText()).trim();
        if (text) return go(text);
      }
      $("trStatus").textContent = "Nothing to paste. Copy a picture or some Japanese text first.";
    } catch {
      $("trStatus").textContent = "Couldn't read the clipboard. Tap Paste again and allow it, or use Type.";
    }
  };
  $("trTypeBtn").onclick = () => {
    $("trTypeForm").classList.toggle("hidden");
    if (!$("trTypeForm").classList.contains("hidden")) $("trTypeText").focus();
  };
  $("trTypeForm").onsubmit = (e) => {
    e.preventDefault();
    const text = $("trTypeText").value.trim();
    if (text) { $("trTypeForm").classList.add("hidden"); go(text); }
  };

  renderHistory();
  let shown = false;
  return {
    show() {
      if (!shown) { shown = true; refreshModels(); }
      if (img) { sizeCanvas(); draw(); }
    },
    showSettings: refreshModels,
  };
}
