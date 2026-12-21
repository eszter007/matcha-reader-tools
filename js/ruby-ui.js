/* Furigana & Pinyin page wiring. The annotators live in pinyin-ruby.js and furigana-ruby.js. */
"use strict";

// Built-in dictionaries, served with the page: CC-CEDICT for pinyin, IPADIC (kuromoji) for furigana.
const BUILTIN_CEDICT_URL = "data/cedict_1_0_ts_utf-8_mdbg.txt.gz";
const KUROMOJI_DIR = "data/kuromoji/";

async function readRubyText(file) {
  let bytes = await readFileBytes(file);
  if (file.name.toLowerCase().endsWith(".gz")) bytes = await gunzip(bytes);
  return new TextDecoder("utf-8").decode(bytes);
}

async function fetchBuiltinCedict() {
  const resp = await fetch(BUILTIN_CEDICT_URL);
  if (!resp.ok) throw new Error(`Could not load the built-in CC-CEDICT (HTTP ${resp.status}).`);
  return new TextDecoder("utf-8").decode(await gunzip(new Uint8Array(await resp.arrayBuffer())));
}

async function loadKuromoji() {
  if (typeof kuromoji === "undefined") await loadScriptOnce("js/vendor/kuromoji/kuromoji.js");
  return new Promise((resolve, reject) => {
    kuromoji.builder({ dicPath: KUROMOJI_DIR }).build((err, tokenizer) => (err ? reject(err) : resolve(tokenizer)));
  });
}

function rubyMethod() {
  return document.querySelector('input[name="ruby-method"]:checked').value;
}

/* Show what applies to the chosen language and method. */
function updateRubyUi() {
  const lang = $("ruby-lang").value;
  const method = rubyMethod();
  $("ruby-ai-fields").hidden = method !== "ai";
  $("ruby-zh-fields").hidden = lang !== "zh";
  $("ruby-method-dict-hint").textContent = lang === "ja"
    ? "Built-in Japanese dictionary (IPADIC). The book stays on this device. Usually right; where the sentence decides a reading, it takes the likelier one."
    : "Built-in CC-CEDICT. The book stays on this device. Usually right; a character with several readings can get the wrong one.";
  $("ruby-method-ai-hint").textContent = "Most accurate: Gemini reads each sentence and picks the reading meant there. Sends the book's text to Google under your own key.";
  saveSetting("ruby-lang", lang);
  saveSetting("ruby-method", method);
}

async function runRuby() {
  const lang = $("ruby-lang").value;
  const ai = rubyMethod() === "ai";
  const epubFiles = [...$("ruby-epub").files];
  if (!epubFiles.length) { logLine("Choose the EPUB first.", "warn"); return; }
  const cedictFile = $("ruby-cedict").files[0];
  const apiKey = $("ruby-key").value.trim();
  const model = $("ruby-model").value.trim() || RUBY_GEMINI_MODEL;
  if (ai && !apiKey) { logLine("AI needs a Gemini API key.", "warn"); return; }
  if (ai) {
    saveSetting("gemini-key", apiKey);
    saveSetting("gemini-model", model);
  }

  const button = $("ruby-run");
  button.disabled = true;
  clearLog();
  const wakeLock = new WakeLock();
  await wakeLock.acquire();
  try {
    const warn = (msg) => logLine("  " + msg, "warn");
    let annotate;
    let suffix;
    let docLabel = "";
    let bookLabel = "";  // "Book 2/5 · " in a batch, empty for one book
    let added = 0;       // Japanese readings in the current book
    const onBatch = (done, total, ok) => {
      setProgress(done, total, `${bookLabel}${docLabel}: request ${done}/${total}`);
      if (!ok) warn("No usable answer for one batch; " + (lang === "ja" ? "left without furigana" : "dictionary readings kept"));
    };

    // The dictionary is loaded once and reused for every book.
    if (lang === "ja") {
      suffix = "-furigana.epub";
      let tokenizer = null;
      if (!ai) {
        setProgress(0, 1, "Loading the Japanese dictionary…");
        tokenizer = await loadKuromoji();
      }
      annotate = async (name, doc) => {
        docLabel = name;
        const furigana = ai
          ? await contextualFurigana(documentPassages(doc),
              (batch) => askPerPassage(batch, FURIGANA_AI_PROMPT, apiKey, model, warn), onBatch)
          : dictionaryFurigana(documentPassages(doc), (text) => tokenizer.tokenize(text));
        let n = 0;
        for (const spans of furigana.values()) n += spans.length;
        added += n;
        logLine(`  ${name}: ${n.toLocaleString()} readings added`);
        return annotateFurigana(doc, furigana);
      };
    } else {
      setProgress(0, 1, "Reading CC-CEDICT…");
      await sleep(0);
      const charReadings = ai ? new Map() : null;
      const cedictText = cedictFile ? await readRubyText(cedictFile) : await fetchBuiltinCedict();
      const words = loadCedictReadings(cedictText, charReadings);
      logLine(`CC-CEDICT${cedictFile ? "" : " (built-in)"}: ${words.size.toLocaleString()} headwords`);
      let skip = new Set();
      const skipTop = parseInt($("ruby-skip-top").value, 10) || 0;
      if (skipTop > 0) {
        const freqFile = $("ruby-frequency").files[0];
        if (!freqFile) throw new Error("Leaving the commonest words bare needs a frequency list.");
        skip = topWords(loadFrequency(await readRubyText(freqFile)).priorities, skipTop);
        logLine(`Skipping the ${skip.size.toLocaleString()} commonest words`);
      }
      const zhuyin = $("ruby-zhuyin").checked;
      const citation = $("ruby-citation").checked;
      suffix = zhuyin ? "-zhuyin.epub" : "-pinyin.epub";
      annotate = async (name, doc) => {
        docLabel = name;
        let contextual = null;
        if (ai) {
          contextual = await contextualReadings(documentPassages(doc), charReadings,
            (batch) => askPerPassage(batch, PINYIN_AI_PROMPT, apiKey, model, warn), onBatch);
          let n = 0;
          for (const m of contextual.values()) n += m.size;
          logLine(`  ${name}: ${n.toLocaleString()} readings confirmed in context`);
        }
        return annotateXhtml(doc, words, skip, zhuyin, contextual, citation);
      };
    }

    if (epubFiles.length === 1) {
      const epubFile = epubFiles[0];
      const result = await rewriteEpub(await readFileBytes(epubFile), annotate,
        (done, total, name) => setProgress(done, total, `Annotated ${done}/${total}: ${name}`));
      finish(result, epubFile, suffix, lang === "ja" ? `${added.toLocaleString()} readings` : "");
      return;
    }

    // Several books: one after another, each written into one zip as soon as it is done, so only
    // the current book's input is held besides the finished outputs. A book that fails is
    // reported and skipped.
    const zip = new ZipWriter();
    const usedNames = new Set();
    const failed = [];
    for (let i = 0; i < epubFiles.length; i++) {
      const epubFile = epubFiles[i];
      bookLabel = `Book ${i + 1}/${epubFiles.length} · `;
      added = 0;
      logLine(`${bookLabel}${epubFile.name}`);
      try {
        const result = await rewriteEpub(await readFileBytes(epubFile), annotate,
          (done, total, name) => setProgress(done, total, `${bookLabel}Annotated ${done}/${total}: ${name}`));
        const outName = uniqueName(outputName(epubFile, suffix), usedNames);
        zip.addFile(outName, new Uint8Array(await result.blob.arrayBuffer()));
        logLine(`  ${result.changed} document(s) annotated${lang === "ja" ? `, ${added.toLocaleString()} readings` : ""}, ` +
          `${formatBytes(result.blob.size)}`);
      } catch (e) {
        failed.push(epubFile.name);
        logLine(`  Error in ${epubFile.name}: ${e.message}`, "error");
        console.error(e);
      }
    }
    const ok = epubFiles.length - failed.length;
    if (ok === 0) throw new Error("No book could be annotated.");
    const blob = zip.toBlob();
    logLine(`Done — ${ok} of ${epubFiles.length} books annotated` +
      (failed.length ? `; failed: ${failed.join(", ")}` : "") + `, ${formatBytes(blob.size)}.`);
    downloadBlob(blob, "books" + suffix.replace(/\.epub$/, ".zip"));
    setProgress(1, 1, "Complete");
  } catch (e) {
    logLine("Error: " + e.message, "error");
    console.error(e);
  } finally {
    button.disabled = false;
    wakeLock.release();
  }
}

function outputName(epubFile, suffix) {
  return epubFile.name.replace(/\.epub$/i, "") + suffix;
}

/* name, or "name (2).epub" etc. when an earlier book in the zip already took it. */
function uniqueName(name, used) {
  let out = name;
  for (let n = 2; used.has(out); n++) out = name.replace(/(\.epub)$/i, ` (${n})$1`);
  used.add(out);
  return out;
}

function finish(result, epubFile, suffix, extra) {
  const outName = outputName(epubFile, suffix);
  logLine(`Done — ${result.changed} document(s) annotated${extra ? ", " + extra : ""}, ${formatBytes(result.blob.size)}.`);
  downloadBlob(result.blob, outName);
  setProgress(1, 1, "Complete");
}

if (typeof document !== "undefined" && document.getElementById("ruby-run")) {
  $("ruby-run").addEventListener("click", runRuby);
  $("ruby-key").value = loadSetting("gemini-key", "");
  $("ruby-model").value = loadGeminiModel(RUBY_GEMINI_MODEL);
  const lang = loadSetting("ruby-lang", "ja");
  if (lang === "ja" || lang === "zh") $("ruby-lang").value = lang;
  const method = loadSetting("ruby-method", "dict");
  const radio = document.querySelector(`input[name="ruby-method"][value="${method}"]`);
  if (radio) radio.checked = true;
  $("ruby-lang").addEventListener("change", updateRubyUi);
  for (const r of document.querySelectorAll('input[name="ruby-method"]')) r.addEventListener("change", updateRubyUi);
  $("ruby-epub").addEventListener("change", () => {
    const files = $("ruby-epub").files;
    $("ruby-epub-label").textContent = files.length > 1 ? `${files.length} books selected`
      : files.length ? files[0].name : "Tap to choose one or more EPUBs";
  });
  updateRubyUi();
}
