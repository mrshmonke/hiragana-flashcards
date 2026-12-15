# Hiragana Flashcards & Japanese Tutor

Three apps live here: the Japanese Tutor, Screen Translate (both Linux) and the iPhone app.

## Japanese Tutor (Linux app)

One window with a Claude tutor you can talk to, plus kana and vocab review, a dictionary, and progress tracking. Nothing comes from Google. Voice is free and runs offline on your computer.

Install or update (no sudo):

    curl -fsSL https://raw.githubusercontent.com/mrshmonke/hiragana-flashcards/main/install.sh | bash

Then open **Japanese Tutor** from the app launcher. If the installer says so, run `sudo apt install gir1.2-webkit2-4.1` once (it's the component the window is drawn with). Paste your own Claude API key from [console.anthropic.com](https://console.anthropic.com/settings/keys) into Settings.

- **Tutor**: conversation, Okinawa role-play, drills, anime line breakdowns, or ask anything. Press 🎤 (or Ctrl+M) and talk in Japanese or English; it stops listening when you pause, and reads replies aloud. It corrects mistakes plainly and doesn't flatter. It logs mistakes and new words and keeps notes on your level.
- **Lessons**: a step-by-step course: all of hiragana, then greetings, introducing yourself, first sentences, numbers and prices, ordering food, and Okinawan words. Each lesson is a short read with examples you can hear, then a quiz (80% to pass). Passing a kana lesson adds those rows to Kana practice.
- **Kana**: hiragana or katakana (including the foreign-sound combos like ファ and ティ). Type the romaji, or **Trip Up** mode for look-alike kana in your set (シ/ツ, ソ/ン...). Always shuffled.
- **Kanji**: about 100 beginner kanji (mostly JLPT N5) in themed sets, with meanings, on/kun readings and example words you can hear.
- **Vocab**, **Dictionary**, **Progress** (streak, minutes, kana chart, mix-ups, mistakes, API spend, export/import).
- **Kana font**: Textbook (like a printed chart) or Variable (rotating styles).

### How it's built

- `hiragana.py` is the app: a GTK window with a WebKitGTK view. It falls back to the original GTK flashcards if WebKitGTK isn't installed. It updates itself from this repo (bump `APP_VERSION`); the UI and helper files are re-downloaded when the version changes.
- `docs/` is the UI (plain HTML/JS). It talks to Claude directly with your key (official Anthropic TypeScript SDK, vendored in `docs/vendor/`). Fonts are bundled in `docs/fonts/`.
- `voice-helper/jp_voice.py` runs only while the app is open, on 127.0.0.1:8770. It serves the UI and does speech: [faster-whisper](https://github.com/SYSTRAN/faster-whisper) to hear you (model chosen in Settings: tiny/base for weak machines up to large-v3-turbo), Open JTalk (pyopenjtalk) for the Japanese voice, and Piper for English. It records from the microphone itself (parecord, arecord or pw-record).
- `voice-helper/setup-voice.sh` installs the voice parts into `~/.local/share/japanese-tutor/venv` using [uv](https://github.com/astral-sh/uv). About 1 GB on disk plus the Whisper model.
- To work on the UI in a browser: `cd docs && python3 -m http.server 8000`, and run `python3 voice-helper/jp_voice.py` for voice.

## Screen Translate (Linux)

Drag a box around Japanese text anywhere on screen (anime subtitles, games, websites) and a small box pops up next to it with tabs: **Romaji** (shown first), **English**, **Grammar** (click any word for its reading, meaning, dictionary form and what the particle or ending does), **Kanji** (meanings, on/kun readings, strokes, common words) and **Culture** (politeness level, name suffixes, rough or anime-only speech, set phrases, Okinawan words).

Install or update (no sudo):

    curl -fsSL https://raw.githubusercontent.com/mrshmonke/hiragana-flashcards/main/install-translate.sh | bash

Then open **Screen Translate** from the app launcher (right-click its dock icon > Pin to Dash to keep it there). It's a small window that stays open: click **New translation** and drag a box. It also lists your recent translations; click one to reopen it. From anywhere, **Super (Windows key)+Shift+J** starts a new translation. Esc cancels or closes a box. In the box: ⟳ reads the same spot again (next line of dialogue), ⧉ copies, + starts a new selection, ⚙ settings. The first time, GNOME may ask to allow screenshots.

- Works on GNOME (first) and KDE Plasma, Wayland or X11. The screenshot comes from the desktop's screenshot portal; the windows are drawn through XWayland so the box can sit next to your selection.
- Offline and free by default: [manga-ocr](https://github.com/kha-white/manga-ocr) reads the text (good with anime/game fonts and vertical text), [FuguMT](https://huggingface.co/staka/fugumt-ja-en) translates, fugashi + UniDic split the words, JMdict/KANJIDIC give meanings. Nothing from Google. About 2 GB on disk; models download once from Hugging Face.
- Optional: in Settings choose Claude (your own Anthropic API key) or DeepL (your own key, free tier available) for better English. A Claude key also adds "Explain with Claude" buttons on the Grammar and Culture tabs. Text is sent only when you pick one of those.
- Files: `screen-translate/` (`jp_screen_translate.py` is the GTK app run with the system Python; `engine.py` is the OCR/translation worker in `~/.local/share/jp-screen-translate/venv`; grammar and culture notes are plain data in `notes.py`). Settings in `~/.config/jp-screen-translate/settings.json`. Closing the main window quits it; if started only from the shortcut, it quits after 30 idle minutes. Recent translations are kept in `~/.local/share/jp-screen-translate/history.json`. It updates itself: bump `APP_VERSION` in `jp_screen_translate.py`.
- KDE: the installer sets Meta+Shift+J, active after you log out and back in.

## iPhone app

Lessons, Kana (hiragana and katakana, typing and Trip Up), Kanji, Vocab, Dictionary, Translate and Progress on your iPhone. No tutor. Works offline, no App Store, no Mac needed.

1. On the iPhone, open **https://mrshmonke.github.io/hiragana-flashcards/ios/** in Safari.
2. Tap Share, then **Add to Home Screen**. Open it from the new **Hiragana** icon.

Progress stays on the phone. To bring progress over from the Linux app, use Progress → Export there and Settings → Import progress on the phone (AirDrop or Files works for moving the file). The code is `docs/ios/`; it shares the word list and review scheduling (`docs/data.js`, `kana.js`, `store.js`) with the Linux app, so new words show up in both. Updates download in the background and appear on the next launch; bump `CACHE` in `docs/ios/sw.js` if you add files.

### Translate (screenshots and photos)

The iPhone version of Screen Translate. Take a screenshot (or a photo of a sign or menu), tap **Choose screenshot**, then drag a box around the Japanese; pinch to zoom in first for small text. You get the same tabs as on Linux: **Romaji**, **English**, **Grammar** (tap a word: reading, dictionary form, the meaning that fits this sentence first, then other meanings, and what a particle or ending does), **Kanji** and **Culture**. **Paste** takes a copied picture or copied Japanese text, **Type** lets you enter or fix text, and **Fix text** corrects a misread before translating again. Recent translations are listed below.

- Runs on the phone, offline after the first use: the same models as the Linux app ([manga-ocr](https://github.com/kha-white/manga-ocr) reads, [FuguMT](https://huggingface.co/staka/fugumt-ja-en) translates, 8-bit ONNX versions run with onnxruntime-web, about 250 MB downloaded once from Hugging Face; Settings → Translate can remove them). Words are split with kuromoji and looked up in JMdict/KANJIDIC2. Nothing from Google.
- Optional: Settings → Translate → Claude, with your own API key, for more natural English and "Ask Claude" buttons on Grammar and Culture.
- Code: `docs/ios/translate-ui.js` (screen), `docs/translate/` (`engine.js` cropping and Claude, `worker.js` + `models.js` the models, `analyse.js` word breakdown, ported from `screen-translate/engine.py`, `romaji.js` and `notes.js` from the Linux app). The dictionary files in `docs/translate/data/` and `notes.js` are generated by `screen-translate/make_web_dict.py`; `screen-translate/test_web_models.mjs` checks the models outside the browser.

### Adding lessons

Lessons are plain data in `docs/lessons.js`; the format is described at the top of that file. Append a lesson to `LESSONS` and it shows up in both apps (bump `APP_VERSION` in `hiragana.py`, and `CACHE` in `docs/ios/sw.js`). Never change a published lesson's `id`, since progress is saved under it.

## Original flashcards (fallback)

If WebKitGTK isn't installed, `hiragana.py` opens the original GTK flashcards (Kana, Vocab, Dictionary) instead, with a note on how to get the tutor window.
