/* anki.html: pick an .apkg, choose decks, download their files for the SD card. */
"use strict";

const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

let SQL = null;
let apkg = null, collection = null, decks = [];

async function loadSql() {
  if (!SQL) SQL = await initSqlJs({ locateFile: (f) => "js/vendor/sqljs/" + f });
  return SQL;
}

/* A picture's pixels on white, or null when the browser cannot read it. */
async function decodePicture(bytes, name) {
  const svg = /\.svg(#w\d+)?$/i.test(name);
  const blob = new Blob([bytes], svg ? { type: "image/svg+xml" } : {});
  let picture = null, address = null;
  try {
    if (svg) {  // createImageBitmap takes no SVG
      address = URL.createObjectURL(blob);
      picture = new Image();
      picture.src = address;
      await picture.decode();
    } else {
      picture = await createImageBitmap(blob);
    }
    const w = picture.naturalWidth || picture.width, h = picture.naturalHeight || picture.height;
    if (!w || !h) return null;
    const canvas = makeCanvas(w, h);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(picture, 0, 0, w, h);
    return { rgba: ctx.getImageData(0, 0, w, h).data, w, h };
  } catch (e) {
    return null;
  } finally {
    if (address) URL.revokeObjectURL(address);
    if (picture && picture.close) picture.close();
  }
}

function isChildOf(name, parent) { return name.startsWith(parent + "::"); }

function renderDeckList() {
  const list = $("anki-decks");
  list.textContent = "";
  for (const deck of decks) {
    const label = document.createElement("label");
    label.style.paddingLeft = `${0.9 + (deck.name.split("::").length - 1) * 1.5}rem`;
    const box = document.createElement("input");
    box.type = "checkbox";
    box.value = deck.id;
    box.checked = !deck.name.includes("::");
    box.className = "anki-deck";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = deck.name.split("::").pop();
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = plural(deck.cards, "card");
    label.append(box, name, count);
    list.append(label);
  }
  $("anki-sub-hint").hidden = decks.length < 2;
  $("anki-step2-title").textContent = decks.length < 2 ? "Download it for the reader" : "Pick your decks";
  updateSelection();
}

/* A ticked deck includes its subdecks: their boxes show as ticked and cannot be changed. */
function updateSelection() {
  const byId = new Map(decks.map((d) => [d.id, d]));
  for (const box of document.querySelectorAll(".anki-deck")) {
    if (box.disabled) box.checked = false;  // ticked by its parent only
    box.disabled = false;
  }
  const ticked = selectedDecks();
  for (const box of document.querySelectorAll(".anki-deck")) {
    const covered = ticked.some((t) => isChildOf(byId.get(box.value).name, t.name));
    box.disabled = covered;
    box.checked = covered || ticked.includes(byId.get(box.value));
  }
  const n = selectedDecks().length;
  $("anki-run").disabled = n === 0;
  $("anki-run").textContent = n > 1 ? `Download ${n} decks` : "Download deck";
}

function selectedDecks() {
  const byId = new Map(decks.map((d) => [d.id, d]));
  return [...document.querySelectorAll(".anki-deck")].filter((b) => b.checked && !b.disabled)
    .map((b) => byId.get(b.value));
}

function showDecks(on) {
  $("anki-pick").hidden = !on;
  $("anki-empty").hidden = on;
}

async function openPackage(file) {
  clearLog();
  showDecks(false);
  $("anki-done").hidden = true;
  $("anki-drop").classList.add("chosen");
  $("anki-file-name").textContent = file.name;
  $("anki-file-info").textContent = "Opening…";
  if (apkg) { apkg.db.close(); apkg = null; }
  try {
    await loadSql();
    apkg = await openApkg(await readFileBytes(file), { SQL, fzstd });
    collection = loadCollection(apkg.db);
    decks = listDecks(apkg.db, collection);
    if (decks.length === 0) throw new Error("There are no cards in this file");
    const cards = decks.filter((d) => !d.name.includes("::")).reduce((n, d) => n + d.cards, 0);
    $("anki-file-info").textContent = `${plural(cards, "card")}, ${formatBytes(file.size)}. Choose another file`;
    announce(`${plural(decks.length, "deck")} found.`);
    renderDeckList();
    showDecks(true);
  } catch (e) {
    $("anki-file-info").textContent = "This file did not open. Choose another file";
    logLine(`${e.message}. Choose an Anki deck, a file that ends in .apkg.`, "error");
  }
}

/* Says what was downloaded and what to do with it. */
function showDone(name, single, cards) {
  const done = $("anki-done");
  done.textContent = `${name} is in your downloads (${plural(cards, "card")}).`;
  done.hidden = false;
  const text = $("anki-copy-text");
  const code = (t) => { const c = document.createElement("code"); c.textContent = t; return c; };
  text.replaceChildren(...(single ? ["Put ", code(name)] : ["Unzip ", code(name), " and put the ", code(".deck"), " files"]),
                       " into the folder ", code("flashcards"), " on the SD card. If there is no such folder, make one.");
  announce(done.textContent);
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  $("anki-step3").scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "nearest" });
}

async function build() {
  const chosen = selectedDecks();
  if (!apkg || chosen.length === 0) return;
  const run = $("anki-run");
  run.disabled = true;
  clearLog();
  $("anki-done").hidden = true;
  const lock = new WakeLock();
  await lock.acquire();
  try {
    const files = [];
    const used = new Set();
    let total = 0;
    for (const deck of chosen) {
      const onProgress = async (done, all, what) => {
        setProgress(done, all, `${deck.name}: ${done} of ${all} ${what}`);
        await sleep(0);
      };
      const made = await deckFile(apkg, collection, deck, decodePicture, { onProgress });
      const base = fileStem(deck.name);
      let stem = base;
      for (let n = 2; used.has(stem.toLowerCase()); n++) stem = `${base} ${n}`;
      used.add(stem.toLowerCase());
      files.push([`${stem}.deck`, made.parts]);
      total += made.cards;
      if (made.imagesMissing) {
        logLine(`${deck.name}: ${plural(made.imagesMissing, "picture")} missing or not readable. The cards work without.`, "warn");
      }
    }
    const single = files.length === 1;
    const name = single ? files[0][0] : "anki-decks.zip";
    if (single) {
      downloadBlob(new Blob(files[0][1]), name);
    } else {
      const zip = new ZipWriter();
      for (const [file, parts] of files) zip.addFile(file, concatBytes(parts));
      downloadBlob(zip.toBlob(), name);
    }
    showDone(name, single, total);
  } catch (e) {
    logLine(`Error: ${e.message}`, "error");
  } finally {
    hideProgress();
    lock.release();
    run.disabled = false;
  }
}

$("anki-file").addEventListener("change", (e) => {
  const file = e.target.files[0];
  e.target.value = "";  // the same file can be chosen again
  if (file) openPackage(file);
});
$("anki-run").addEventListener("click", build);
$("anki-decks").addEventListener("change", updateSelection);

// The whole page takes a dropped file, so a near miss does not make the browser open it.
const isFile = (e) => e.dataTransfer && [...e.dataTransfer.types].includes("Files");
let dragDepth = 0;
const showDrag = (on) => $("anki-drop").classList.toggle("over", on);
addEventListener("dragenter", (e) => { if (isFile(e)) { dragDepth++; showDrag(true); } });
addEventListener("dragleave", (e) => { if (isFile(e) && --dragDepth <= 0) { dragDepth = 0; showDrag(false); } });
addEventListener("dragover", (e) => { if (isFile(e)) e.preventDefault(); });
addEventListener("drop", (e) => {
  if (!isFile(e)) return;
  e.preventDefault();
  dragDepth = 0;
  showDrag(false);
  if (e.dataTransfer.files[0]) openPackage(e.dataTransfer.files[0]);
});
