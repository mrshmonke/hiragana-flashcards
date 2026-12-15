// Checks the iPhone Translate tab's models (docs/translate/models.js) outside the browser,
// with the same code the phone runs: reads text from pictures and translates sentences.
//
//   npm i onnxruntime-node @huggingface/tokenizers
//   node test_web_models.mjs MODELS_DIR [picture.png ...]
//
// MODELS_DIR holds the Hugging Face repos named in models.js, as downloaded with
//   curl -L --create-dirs -o MODELS_DIR/<repo>/<file> https://huggingface.co/<repo>/resolve/main/<file>
// Each picture is read whole (as if the box covered all of it), scaled with Pillow.
import ort from "onnxruntime-node";
import { Tokenizer } from "@huggingface/tokenizers";
import fs from "fs";
import { execFileSync } from "child_process";
import * as M from "../docs/translate/models.js";

const [dir, ...pictures] = process.argv.slice(2);
if (!dir) { console.error("usage: node test_web_models.mjs MODELS_DIR [picture.png ...]"); process.exit(2); }
const local = (f) => `${dir}/${M.FILES[f].replace("/resolve/main/", "/")}`;

if (pictures.length) {
  const ocr = { encoder: await ort.InferenceSession.create(local("ocrEncoder")), decoder: await ort.InferenceSession.create(local("ocrDecoder")) };
  const vocab = M.parseVocab(fs.readFileSync(local("ocrVocab"), "utf8"));
  for (const pic of pictures) {
    // PIL does the resize, like manga-ocr's own preprocessing
    const rgba = execFileSync("python3", ["-c",
      "import sys;from PIL import Image;sys.stdout.buffer.write(Image.open(sys.argv[1]).convert('L').convert('RGB').resize((224,224),Image.BILINEAR).convert('RGBA').tobytes())", pic]);
    console.log("OCR", pic, "->", await M.ocrRead(ort, ocr, vocab, M.ocrPixels(ort, rgba)));
  }
}

const tok = new Tokenizer(M.fixMtTokenizerJson(JSON.parse(fs.readFileSync(local("mtTokenizer")))), JSON.parse(fs.readFileSync(local("mtTokenizerConfig"))));
const mt = { encoder: await ort.InferenceSession.create(local("mtEncoder")), decoder: await ort.InferenceSession.create(local("mtDecoder")) };
for (const s of ["今日は本当に楽しかったね！", "俺はもう行かなきゃならない。", "明日は雨が降るかもしれないから、傘を持っていったほうがいいよ。",
  "マジかよ…ヤバいって！", "海賊王に、俺はなる！", "この先は危険だ。お前たちはここで待っていろ。"]) {
  console.log("MT", s, "->", await M.translate(ort, mt, tok, s));
}
