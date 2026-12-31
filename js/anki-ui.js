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
    label.style.paddingLeft = `${(deck.name.split("::").length - 1) * 1.25}rem`;
    const box = document.createElement("input");
    box.type = "checkbox";
    box.value = deck.id;
    box.checked = !deck.name.includes("::");
    box.className = "anki-deck";
    const count = document.createElement("span");
    count.className = "hint";
    count.textContent = plural(deck.cards, "card");
    label.append(box, ` ${deck.name.split("::").pop()} `, count);
    list.append(label);
  }
  updateSelection();
}

/* A ticked deck includes its subdecks, so their own boxes are switched off. */
function updateSelection() {
  const byId = new Map(decks.map((d) => [d.id, d]));
  for (const box of document.querySelectorAll(".anki-deck")) box.disabled = false;
  const ticked = selectedDecks();
  for (const box of document.querySelectorAll(".anki-deck")) {
    const covered = ticked.some((t) => isChildOf(byId.get(box.value).name, t.name));
    box.disabled = covered;
    if (covered) box.checked = false;
  }
  $("anki-run").disabled = selectedDecks().length === 0;
}

function selectedDecks() {
  const byId = new Map(decks.map((d) => [d.id, d]));
  return [...document.querySelectorAll(".anki-deck")].filter((b) => b.checked && !b.disabled)
    .map((b) => byId.get(b.value));
}

async function openPackage(file) {
  clearLog();
  $("anki-step2").hidden = true;
  if (apkg) { apkg.db.close(); apkg = null; }
  try {
    logLine(`Reading ${file.name} (${formatBytes(file.size)})…`);
    await loadSql();
    apkg = await openApkg(await readFileBytes(file), { SQL, fzstd });
    collection = loadCollection(apkg.db);
    decks = listDecks(apkg.db, collection);
    if (decks.length === 0) { logLine("No cards in this package.", "error"); return; }
    logLine(`${plural(decks.length, "deck")} found.`);
    renderDeckList();
    $("anki-step2").hidden = false;
  } catch (e) {
    logLine(`Error: ${e.message}. Is this an Anki deck package (.apkg)?`, "error");
  }
}

async function build() {
  const chosen = selectedDecks();
  if (!apkg || chosen.length === 0) return;
  const run = $("anki-run");
  run.disabled = true;
  const lock = new WakeLock();
  await lock.acquire();
  try {
    const zip = new ZipWriter();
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
      zip.addFile(`flashcards/${stem}.deck`, concatBytes(made.parts));
      total += made.cards;
      logLine(`${deck.name}: ${plural(made.cards, "card")}, ${plural(made.images, "picture")}` +
              (made.studied ? `, progress of ${plural(made.studied, "card")}` : "") +
              (made.imagesMissing ? `; ${plural(made.imagesMissing, "picture")} missing or unreadable` : ""),
              made.imagesMissing ? "warn" : "");
    }
    downloadBlob(zip.toBlob(), chosen.length === 1 ? `${fileStem(chosen[0].name)}.zip` : "anki-decks.zip");
    logLine(`Done: ${plural(total, "card")} in ${plural(chosen.length, "deck")}. Unzip the download at the root of the SD card.`);
  } catch (e) {
    logLine(`Error: ${e.message}`, "error");
  } finally {
    hideProgress();
    lock.release();
    run.disabled = false;
  }
}

$("anki-file").addEventListener("change", (e) => { if (e.target.files[0]) openPackage(e.target.files[0]); });
$("anki-run").addEventListener("click", build);
$("anki-decks").addEventListener("change", updateSelection);
