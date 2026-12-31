# 🍵 Matcha Reader Tools

Browser-based converters for the [Matcha Reader](https://github.com/eszter007/matcha-reader)
e-reader firmware, a CrossPoint Reader fork with Japanese and Chinese learning features. Everything runs
client-side: **no installs, no uploads**. Files never leave your device, except panel images sent
to Gemini when you supply your own API key, and a book's text when you choose AI furigana or pinyin.

**Five tools:**

| Tool | Input | Output |
|---|---|---|
| 📖 **Manga Converter** | CBZ / ZIP / EPUB / PDF / page images | One `.matcha` file (firmware 2.0.0-rc-4 and up; a plain stored ZIP, rename to `.zip` to unpack) or the legacy manga folder: renamed pages, panel crops, `panels.idx`/`panels.dat` (with OCR text + translations), `meta.bin`, `toc.idx` — and/or a portable `.epub`, `.pdf`, `.xtc` or `.xtch` |
| 📚 **Dictionary Converter** | Chinese and Cantonese: nothing — pick the simplified, traditional or Cantonese edition, built from sources served with the page. Or your own files — Japanese: Yomitan `.zip` (Jitendex, JMnedict, grammar), jmdict-simplified `.json`/`.json.tgz`, MDict `.mdx`. Chinese and Cantonese: CC-CEDICT / CC-Canto text, the MoE `dict-revised.json`, Yomitan, MDict, a `headword<TAB>definition` TSV, with optional frequency, level, example-sentence and jyutping lists | `dict/<name>.idx` + `.dat` + `.spx` for Japanese; `dictionaries/zh/` or `dictionaries/yue/` with `vocab.*`, `names.*` and `.title` files for Chinese |
| 🔤 **Font Converter** | TTF / OTF (up to 4 styles + fallback font) | `.fonts/<Family>/<Family>_<size>.cpfont` (v4, with kerning + ligatures) |
| 🈷 **Furigana & Pinyin** | One or more Japanese or Chinese EPUBs (+ optionally your own CC-CEDICT and a frequency list) | The same EPUB with furigana, or pinyin / zhuyin, as `<ruby>` over the text; several books come back as one zip |
| 🗂 **Anki Converter** | An Anki deck package (`.apkg`), with its images | `<Deck>.deck` for the folder `flashcards` and the Flashcards plugin (0.1.2 or newer); several decks come as a zip: cards in their own template, pictures ready for the e-ink screen, and progress if the package holds it |

Each tool downloads a zip already laid out for the SD card: unzip it onto the card, or upload the
files via the reader's built-in Wi-Fi web file transfer.

## What the panel detection does

Red boxes are the panels found; numbers are their reading order. Pick the **book type** in step
3 and the rest follows.

<details>
<summary><b>Manga</b> — right to left, then down the page</summary>

The page is cut along its gutters: a gutter running the whole width splits it into rows, a gutter
running the whole height of a row splits that row into columns, and each piece is cut again. So a
full-width panel separates the rows around it, a tall panel beside two stacked shorter ones
resolves correctly, and a tall panel between two columns reads after the right one and before the
left. Where no clean gutter exists (slanted borders, overlapping boxes) the order falls back to a
pairwise rule and a topological sort.

<img src="docs/images/panels-manga.jpg" width="360" alt="A manga page with eight numbered panels, walked right to left">
</details>

<details>
<summary><b>4-koma</b> — each column top to bottom, then the next column</summary>

A 4-koma page is two strips side by side, not rows across the page, so it reads down one column
and then down the next; the row-major order would interleave the two gags. Such pages are spotted on
their own in any book (two or more strips of three or more equal panels sharing their edges), so
the 4-koma extras bound into an ordinary volume come out right without this book type, and a strip
panel the detector cut in two is merged back. Pick the book type for a whole book of strips. It is the same rule
with the axes swapped, so a title page whose left half is one full-height illustration beside a
strip of four still works — the illustration is a column of its own and reads last.

Japanese pages read the right column first. A banner across the top reads before both, being a
tier of its own.

<img src="docs/images/panels-yonkoma-rtl.jpg" width="360" alt="A Japanese 4-koma page: the banner numbered 1, the right strip 2 to 5, the left strip 6 to 9">

Pick the left-to-right variant for a strip page that reads that way, as this English one does.

<img src="docs/images/panels-yonkoma-ltr.jpg" width="360" alt="An English 4-koma page: the left strip numbered 1 to 4, the right strip 5 to 8">
</details>

<details>
<summary><b>Western comic</b> — left to right, then down the page</summary>

The same logic mirrored. The paper border and page number are cropped off first, so the scan
fills the screen.

<img src="docs/images/panels-calvin.jpg" width="360" alt="A Calvin and Hobbes page with eight numbered panels, walked left to right">
</details>

<details>
<summary><b>Western comic</b> — newspaper strip collections</summary>

Trimming the margin before detection is what makes this page come out as all 11 panels.
Untrimmed it returns 9, with one strip left undivided.

<img src="docs/images/panels-moomin-german.jpg" width="360" alt="A Moomin page of four strips with eleven numbered panels">
</details>

<details>
<summary><b>Western comic</b> — another strip page</summary>

Twelve panels across four strips, in reading order.

<img src="docs/images/panels-moomin-english.jpg" width="360" alt="An English Moomin page with twelve numbered panels across four strips">
</details>

<details>
<summary><b>Webtoon / manhwa</b> — one long vertical strip</summary>

The fixed-height tiles it ships in are reassembled and re-cut at the artwork's gutters, so no
page starts or ends mid-panel. A 48-tile chapter became 42 pages filling 90% of the screen on
average.

<img src="docs/images/panels-webtoon.jpg" width="720" alt="Six webtoon pages re-cut from a vertical strip, each with numbered panels">
</details>

## Hosting / running

It's a static site with no build step. Any static host works:

- **GitHub Pages**: enable Pages for this repo (Settings → Pages → Source: *GitHub Actions*).
  The included workflow (`.github/workflows/pages.yml`) deploys on every push to `main`.
- **Locally**: `python3 -m http.server` in the repo root, then open `http://localhost:8000`.

Every page carries its own copy of the shared header and the end of the footer, so pages work
without JavaScript. To change them, edit `partials/header.html` or `partials/footer-end.html`, then
run `python3 scripts/sync_layout.py`. CI fails when a page differs from `partials/`.

The deploy workflow stamps every `css/` and `js/` URL with the commit SHA
(`js/manga-ui.js?v=42dd0bbd`). Pages caches each file for ten minutes, so without this a browser
can pair a fresh page with a stale script. That happened once and killed every control on the
page. Stamping at deploy time means the version cannot be forgotten, and local development keeps
plain paths.

The vendored ONNX Runtime, PDF.js, the YOLO model and the PP-OCR models stay unstamped on purpose:
pinned, rarely changed, and 21 MB for the YOLO model alone. Bump their paths if one is replaced.

## Manga converter options

| Control | Desktop flag | Effect |
|---|---|---|
| **Export format** | `--legacy` for the legacy folder | Any combination of Matcha Reader `.matcha` file (firmware 2.0.0-rc-4 and up), Matcha Reader legacy folder, EPUB, PDF, XTC, XTCH. Nothing preselected. Later steps adapt to the pick. |
| **Book type** | `--ltr` `--trim-margins` `--webtoon` `--yonkoma` | Manga reads right to left. Western comic reads left to right and trims the paper border; the detector is manga-trained, so it misses panels on dense strip layouts and the page warns about it. 4-koma reads every page column by column, top to bottom (`--yonkoma`, with `--ltr` for left column first). Webtoon reassembles the strip and re-cuts it at the artwork's gutters, no model involved. Nothing preselected. |
| **Panels only** | *(browser only)* | Ships panel crops without full pages. A page whose panels miss artwork keeps its full page; so does the cover. |
| **Device** (screen size cards) | `--device NAME` (or `--x4` / `--x3`) | Downscales before detection. 480×800 for the X4/X4C, X4 Pro, Sticky, Papermono, BOOX Picco, Metalio E-Ink 4 and OnePage Reader; 528×792 for the X3; 552×768 for the EEGO Reader A4; 540×960 for the M5Paper v1.1, LilyGo T5 S3 and M5Stack PaperS3; 684×1216 for the Metalio E-Ink 4 Plus; or a custom 1–4096 px size (browser only). `--device` names: `x4`, `x4c`, `x4pro`, `sticky`, `papermono`, `picco`, `metalio`, `onepage`, `x3`, `eego`, `m5paper`, `lilygo`, `papers3`, `metalio4plus`. Never upscales. Full resolution warns: the Xteink firmware struggles with it. |
| **Choose a folder** | `convert_mokuro_library.py` (whole Mokuro library) | A folder of page images (chapter folders keep every page), or Mokuro volumes: one volume, a series, or a whole library of series folders and series `.zip`/`.cbz`. Each Mokuro volume becomes its own book, converted and downloaded one after another; `vol1.mo.mokuro` with `vol1/` works too. |
| **Text recognition** | `--ocr builtin\|gemini\|none` (`--no-ocr` is Skip) | *Built-in* (the default) reads Japanese and Chinese with [PP-OCRv6_manga](https://huggingface.co/Kellenok/PP-OCRv6_manga): no key, nothing uploaded, 12 MB downloaded on first use, 2–3 s a page, no translations. *Gemini* reads any language and translates, with your API key. *Skip* stores panels without text, so word lookup is off. A Mokuro volume keeps its own text. The desktop tool picks Gemini when given a key. |
| **Panel crop margin** | `--panel-margin` | Pixels added around each cropped panel. Default 10. |
| **Only convert first N pages** | `--max-pages` | For testing. Default: all pages. |
| **Page order** (Advanced) | `--page-order-file` | File names in reading order, one per line: a full path (`ch01/001.jpg`) or a name only one page has. Pages not listed are left out. Empty: sorted by name. |
| **Check the text** | *(browser only)* | Built-in recognition and Mokuro volumes (whose text has no unsure marks). Reads every page before converting and lists the lines it was unsure of. Fix a line, press Enter to keep it and go to the next unsure one, mark a bubble as not text, clear a page's unsure lines at once (pages of background lettering), or add a bubble the reader missed: draw it on the page (or place it with the keyboard) and type its text, one printed line per row. Works with the keyboard alone and with a screen reader. Nothing is dropped unless you drop it; untouched pages are read again when converting. |
| **Translate into** | *(browser only)* | Language the translations come back in. The desktop tool always uses English. |
| **Language** (step 5) | `--language` | Splits reading stats by language, and tells OCR what to expect. `jp`→`ja`, `cn`→`zh`, `kr`→`ko`; `zh-Hant` kept intact. |
| **Title**, **Author**, **Series**, **Volume** (step 5) | `--title` `--author` `--series` `--series-index` | Written to the book's details. Left empty, they come from the book itself (a CBZ's ComicInfo, an EPUB's metadata) or its file name. |
| **Chapter list** | `--toc-file` | One chapter per line, counting pages from 0 in the finished book. The page takes `page \| title`, the file takes `page<Tab>title`. Replaces the chapters found in the file. |
| **Split two-page spreads** | `--split-spreads` | Cuts each landscape page into its two pages, right-hand page first for manga. Chapters move with their pages. Disabled for webtoons and Mokuro volumes. |
| **AI panel detection** | — | YOLO26 in-browser, on the page at full resolution. Art no confident panel covers is added from the model's weaker guesses or the page's ink; blank boxes (a page number's margin, an empty gap) are dropped. Untick for the gutter heuristic, which is also the automatic fallback: it cuts the page along its white or black gutters, one region at a time. Disabled for webtoons, whose panels come from gutters. |
| **Spot 4-koma pages** | `--no-yonkoma-detect` to turn off | Reads a page of side-by-side strips one strip at a time. On by default. |
| **Turn wide panels sideways** | — | EPUB, PDF and XTC/XTCH only: those bake in orientation. The Matcha format rotates on the device instead. |
| **Black-and-white pages** | `--mono` | Dithered black-and-white pages. One fast refresh on the device. Best for line art. |
| **Brightness** | *(browser only)* | Gamma applied before dithering, for scans that come out darker than the original. Affects black-and-white pages and XTC/XTCH only. |
| **Dot pattern** | *(browser only)* | Smooth (Floyd–Steinberg), Crisp (Atkinson) or Grid (ordered). Affects black-and-white pages and XTC/XTCH only. |
| **Fix faded scans**, **Sharpen**, **Darker greys** | *(browser only)* | Clean-up before conversion, with a before/after preview. |

Desktop-only inputs: `--output-dir` (required) names the book folder, packed into `<output-dir>.matcha` unless `--legacy`. `--gemini-key-file` reads the Gemini key from a file.

**EPUB** is fixed-layout EPUB 3, right-to-left, each page followed by its panels, with the chapter
list carried over. **PDF** holds the same images, one per page, for any PDF viewer. **XTC / XTCH** is Xteink's own format for the stock firmware, 1-bit and 4-level
grayscale; XTCH needs a page height divisible by 8. All are browser-only, as is Panels only.

Panel crops go in a `panels/` subfolder so the device does not walk a crop per panel when opening
the book. The older flat layout still works; re-convert for the faster open.

## Chinese dictionaries

For Chinese and Cantonese the Dictionary page offers ready-made editions, built from sources served
with the page ([`data/README.md`](data/README.md)), so there is nothing to download first:

| Edition | Equivalent desktop run |
|---|---|
| **Simplified** | CC-CEDICT, `--frequency` jieba `dict.txt`, `--levels hsk30.csv --level-name HSK`, Tatoeba `--examples-script simplified`, `--split-names` |
| **Traditional** | The same with jieba `dict.txt.big`, `--levels tocfl-202307.csv --level-name TOCFL`, `--examples-script traditional` and `--zhuyin` |
| **Cantonese** | `--lang yue`, CC-Canto and CC-CEDICT, `--jyutping cccedict-canto-readings`, Tatoeba Cantonese `--examples-script traditional`, `--split-names` |

All three are byte-identical to `convert_jmdict.py` on the same files (the Cantonese one needs
the converter's CC-Canto comment fix, matcha-reader#401). The Chinese two match the firmware's
`dictionaries-zh` release packs, except that the traditional pack also merges the MoE dictionary.
**My own files** opens the full form below. The **Language** choice decides the folder the zip
lays out: `dictionaries/zh/` for Chinese (one folder serves simplified and traditional books
alike, both forms of every word are indexed), `dictionaries/yue/` for Cantonese. Japanese keeps
`dict/`.

| Control | Desktop flag | Effect |
|---|---|---|
| **Dictionary file(s)** | `--input` (repeatable) | CC-CEDICT `.u8`/`.txt`/`.gz`, CC-Canto, `dict-revised.json` (unpack the `.xz` first; the browser has no xz), Yomitan `.zip`, MDict `.mdx`, `.tsv`. Several files merge; a word in two shows both entries, CC-CEDICT first. |
| **Word frequency list** | `--frequency`, `--frequency-kind` | jieba `dict.txt` / `dict.txt.big`, BCC, SUBTLEX, or any one-word-per-row list. Ranks the entries so the common sense shows first and the device's page segmentation prefers common words; a word missing from the list takes its other-script form's rank. |
| **Graded word list** + label | `--levels`, `--level-name` | `hsk30.csv` or `tocfl-202307.csv` from the ivankra repos: each entry gets a `[HSK 3]`-style tag on its grammar line. Variant cells (`你/妳`, `爸爸\|爸`) count for every form. |
| **Example sentences** + script | `--examples`, `--examples-script` | A Tatoeba sentence-pairs export or a `sentence<TAB>translation` file; entries of two or more characters get up to two short examples, in the chosen script only. |
| **Cantonese readings** | `--jyutping` | `cccedict-canto-readings`: jyutping after the pinyin of every CC-CEDICT entry it covers. |
| **Zhuyin** | `--zhuyin` | Bopomofo beside the pinyin. |
| **Proper nouns to names** | `--split-names` | Capitalised CC-CEDICT entries (places, people, dynasties) go to `names.*` and show as Name entries; languages, nationalities, weekdays, months and festivals stay in the vocabulary. |
| **Dictionary name** | `--title` | The footer label, `vocab.title`; default is the sources joined (`CC-CEDICT + MoE`). |

Two options apply to every language's own files:

| Control | Desktop flag | Effect |
|---|---|---|
| **Which dictionary is this?** | `--name vocab\|names\|grammar\|kanji\|hanzi` | The slot the files fill. *Kanji* (Japanese) or *Hanzi* (Chinese) takes a Yomitan kanji dictionary such as KANJIDIC and writes `kanji.*` or `hanzi.*`, one entry per character. |
| **Pitch accent** (Japanese) | `--pitch` (repeatable) | A Yomitan pitch-accent `.zip` such as NHK 2016, or kanjium's `accents.txt`: the lookup panel draws a line over the high syllables of each reading. A second file is a fallback. Off unless a file is chosen. |
| **Word partners** (Japanese) | `--partners` | A word-partner `.tsv` built from Japanese Wikipedia (CC BY-SA 4.0): the entry for a word's main reading ends with up to three words most often used with it (雨: `→ Often with: が降る · に濡れる · 激しい`). Vocab slot only, meant for Jitendex. Off unless a file is chosen. |
| **Furigana** (Japanese) | `--furigana` | A JmdictFurigana `.json` or `.zip`: each kanji headword's reading line gets per-kanji furigana. Off unless a file is chosen. The page cannot download the file itself (`--furigana auto`). |
| **Pictures** | `--images` | Automatic. When a Yomitan dictionary carries pictures, they become 2-bit grayscale BMPs in `images/` beside the dictionary, with the same file names, sizes and BMP headers as the desktop tool. The browser scales and dithers them itself, so the pixels differ slightly. A large dictionary can hold thousands of pictures (デジタル大辞泉: about 15,000, 380 MB). |

When several files merge, each entry starts with a line naming the dictionary it came from, as in
the desktop tool.

**Korean** (`--lang ko`) takes a Yomitan `.zip` such as KRDICT, MDict `.mdx` or a `.tsv` and writes
a StarDict dictionary to `dictionaries/ko/<name>/<name>.ifo`, `.idx` and `.dict`, where `<name>` is
the first file's name. Each headword is one entry; homographs are numbered ① ②, each with its
reading and tags on its first line (`[먹따] 〔동사 · 초급〕`).

## Furigana & Pinyin

Adds readings above the text of an EPUB, the way the reader shows a book's own ruby, with its
Furigana or Pinyin / Zhuyin toggle to hide them. Existing ruby, scripts, styles and the head are
left alone.

Pinyin is written as spoken: 一 and 不 change tone before the next syllable (一个 yí gè, 不是
bú shì), particles such as 了, 着 and 得 take the neutral tone, and 儿 joins the syllable before it
(哪儿 nǎr). **Dictionary tones only** keeps each character's own tone instead.

| | Dictionary | AI (Gemini) |
|---|---|---|
| **Chinese** — `tools/pinyin_ruby/add_pinyin_ruby.py` | Longest-match segmentation against CC-CEDICT (a built-in copy, or your own file), one `<rt>` per character, the everyday reading of a word over a surname's. Nothing leaves the device. | `--ai`: Gemini reads each sentence and picks the reading meant there (石 *shí* or *dàn*); a reading is used only when CC-CEDICT lists it for that character. |
| **Japanese** — `tools/furigana_ruby/add_furigana_ruby.py` | Page only (the firmware's tool has none): the built-in IPADIC, via [kuromoji.js](https://github.com/takuyaa/kuromoji.js), splits each sentence into words and gives each its likeliest reading (今日 is always *きょう*). Nothing leaves the device. | Gemini lists each word with its reading; a reading is used only when it is kana and fits the word as written, so okurigana stays bare. |

The AI method sends the book's text to Google, sentence by sentence, under your own key (shared
with the Manga page, kept in `localStorage`). Chinese can also leave the N commonest words of a
frequency list bare, and write zhuyin instead of pinyin. The built-in dictionaries and their
licences are listed in [`data/README.md`](data/README.md).

## Fidelity to the firmware's Python tools

Ports of the firmware's scripts, not reimplementations from the spec.

| Tool | Ports | Output |
|---|---|---|
| Manga | `tools/manga_convert/convert_manga.py` | Byte-identical, given the same input pixels |
| Dictionary | `tools/dict_convert/convert_jmdict.py` (Japanese, Chinese and Cantonese paths), `scripts/gen_dict_spx.py` | Byte-identical |
| Furigana & Pinyin | `tools/furigana_ruby/add_furigana_ruby.py`, `tools/pinyin_ruby/add_pinyin_ruby.py`, `tools/ruby_common/ruby_epub.py` | Identical XHTML for the same model answers; the zip is stored rather than deflated. Japanese dictionary furigana has no Python counterpart |
| Fonts | `lib/EpdFont/scripts/fontconvert_sdcard.py` | Byte-identical except glyph bitmaps |

Three places where pixels differ, each verified within ±2 px: AI detection (same
[YOLO26 model](https://huggingface.co/leoxs22/manga-panel-detector-yolo26n), ONNX Runtime instead
of PyTorch, so float rounding differs), downscaling and PDF rasterization (browser canvas and
PDF.js instead of Pillow and PyMuPDF), and glyph bitmaps (the browser's font engine instead of
FreeType). Post-processing after detection is identical. Everything else is pixel-exact.

`js/mdx.js` additionally ports `readmdict` for MDict input: engine 1.2/2.0, zlib/LZO/uncompressed
blocks, `Encrypted=2` key-index encryption, and `Encrypted=1` registration encryption given the
owner's code and the email it was issued to. Without one it falls back to a key-block scan, which
recovers most such files.

## Tests

The suite generates reference output with the firmware's Python tools and compares bytes. It
needs a checkout of the firmware repo next door, or `MATCHA_READER=/path/to/repo`:

```bash
pip install Pillow freetype-py fonttools    # for reference generation
pip install numpy onnxruntime               # optional: YOLO panel-detection references
pip install pymupdf                          # optional: PDF-input references
pip install readmdict python-lzo             # optional: MDict .mdx references (needs liblzo2-dev)
python3 test/gen_references.py             # build fixtures + Python references

npm install onnxruntime-web                # optional: YOLO detection in the Node tests
node test/node/run.cjs                     # pure-logic byte comparisons (Node ≥ 18)

npm install playwright                     # browser end-to-end (drives the real pages)
python3 /path/to/matcha-reader/lib/EpdFont/scripts/fontconvert_sdcard.py \
  --intervals latin-ext --size 14 --style regular \
  /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf \
  -o test/fixtures/ref_font/DejaVuSans_14.cpfont
node test/browser/e2e.mjs
```

## Notes & limits

- **Built-in text recognition** reads Japanese and Chinese only, with no translations. It
  runs on the CPU, so a 200-page volume takes several minutes. Its "unsure" mark comes from the
  least certain character of a line: it catches most misreads, but not one the model is sure of,
  such as a sound effect cut short.
- **Gemini OCR** needs your own API key. Rate limits can make long volumes slow, so
  the converter retries with backoff and keeps the screen awake. *Stop* still packages every
  finished page. The key lives in `localStorage` and goes only to Google.
- **Memory**: pages are processed one at a time, but the output zip is assembled in memory. Very
  large volumes may struggle on low-RAM devices.
- Needs `DecompressionStream`: Chrome/Edge ≥ 80, Safari ≥ 16.4, Firefox ≥ 113.

## License

MIT — see [LICENSE](LICENSE). The PP-OCR models in `models/ppocr/` are Apache-2.0; see
[models/ppocr/README.md](models/ppocr/README.md).

Icons: [Tabler Icons](https://tabler.io/icons) by Paweł Kuna, MIT License.
