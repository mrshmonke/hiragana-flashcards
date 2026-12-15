# Third-party files

Copied unchanged from npm so the app works offline and loads nothing from a CDN.

| Folder | Package | Version | License | Used by |
|---|---|---|---|---|
| `onnxruntime/` | `onnxruntime-web` (`ort.wasm.min.mjs`, `ort-wasm-simd-threaded.{mjs,wasm}`) | 1.31.1 | MIT | Translate tab: runs the OCR and translation models |
| `tokenizers/` | `@huggingface/tokenizers` (`tokenizers.min.mjs`) | 0.2.0 | Apache-2.0 | Translate tab: FuguMT tokenizer |
| `kuromoji/` | `kuromoji` (`build/kuromoji.js`, `dict/`) | 0.1.2 | Apache-2.0 (IPADIC dictionary: its own permissive license, see kuromoji's NOTICE) | Translate tab: splits sentences into words |
| `anthropic-sdk-1.11.0.js` | `@anthropic-ai/sdk` | 1.11.0 | MIT | Tutor, and the Translate tab's optional Claude mode |

Data in `../translate/data/` is built from JMdict and KANJIDIC2 (© the Electronic Dictionary
Research and Development Group, CC BY-SA 4.0) by `screen-translate/make_web_dict.py`.
The OCR and translation models are downloaded on the phone from Hugging Face the first
time they're used: manga-ocr (Apache-2.0) and FuguMT (CC BY-SA 4.0).
