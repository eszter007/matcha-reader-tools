#!/usr/bin/env node
/* anki-core.js against the add-on of matcha-anki-server (addon/flashcards_plugin_sync/deck_file.py):
 * both make a deck file of the same cards, and every section must be the same. */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");
const FIXTURES = path.join(ROOT, "test", "fixtures", "anki");

const zip = require("../../js/zip.js");
global.ZipReader = zip.ZipReader;
const anki = require("../../js/anki-core.js");
const initSqlJs = require("../../js/vendor/sqljs/sql-wasm.js");
const fzstd = require("../../js/vendor/fzstd/fzstd.js");

let failures = 0;
function check(name, condition, detail) {
  if (condition) console.log(`  ok   ${name}`);
  else { console.error(`  FAIL ${name}${detail ? ": " + detail : ""}`); failures++; }
}

/* A deck file as { json, ids, states, sides: Map(card -> [front, back]), css, own, pictures }. */
function parse(bytes) {
  const out = { sides: new Map(), css: {}, own: {}, pictures: new Map(), ended: false };
  let at = 4;
  const text = (b) => b.toString("utf8");
  while (at < bytes.length) {
    const kind = bytes[at], data = bytes.subarray(at + 5, at + 5 + bytes.readUInt32LE(at + 1));
    at += 5 + data.length;
    if (kind === 0) out.ended = at === bytes.length;
    if (kind === 1) out.json = JSON.parse(text(data));
    if (kind === 3) out.ids = data.toString("hex");
    if (kind === 4) out.states = data;
    if (kind === 5) Object.assign(out.css, JSON.parse(text(data)));
    if (kind === 7) for (const r of JSON.parse(text(data))) out.own[r.id] = r.fields;
    if (kind === 6) out.pictures.set(text(data.subarray(2, 2 + data.readUInt16LE(0))), data.subarray(2 + data.readUInt16LE(0)));
    if (kind !== 2) continue;
    let p = 4;
    for (let n = data.readUInt32LE(0); n > 0; n--) {
      const id = data.readBigUInt64LE(p), sides = [];
      p += 8;
      for (let k = 0; k < 2; k++) {
        const len = data.readUInt32LE(p);
        sides.push(text(data.subarray(p + 4, p + 4 + len)));
        p += 4 + len;
      }
      out.sides.set(String(id), sides);
    }
  }
  return out;
}

// Anki gives a hint a random id.
const plainHint = (html) => (html || "").replace(/hint[0-9a-f]+/g, "hint0");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (o) => Object.fromEntries(Object.entries(o).sort());

function unitChecks() {
  check("furigana", anki.furigana("日本語[にほんご]を 勉強[べんきょう]", "ruby") ===
        "<ruby><rb>日本語</rb><rt>にほんご</rt></ruby>を<ruby><rb>勉強</rb><rt>べんきょう</rt></ruby>");
  check("nested cloze", anki.renderCloze("{{c1::a {{c2::b}} c}}", 2, false) ===
        '<span class="cloze-inactive" data-ordinal="1">a <span class="cloze" data-cloze="b" data-ordinal="2">[...]</span> c</span>');
  check("cloze hint after the first ::", anki.renderCloze("{{c1::a::h::x}}", 1, false) ===
        '<span class="cloze" data-cloze="a" data-ordinal="1">[h::x]</span>');
  check("unclosed cloze left out", anki.renderCloze("x {{c1::open", 1, false) === "x ");
  check("empty field with <br>", anki.fieldIsEmpty(" <br> <div></div>"));
  check("text kept after a dropped element", anki.forDevice("<button>x</button>after") === "after");
  check("nested elements dropped", anki.forDevice('a<div style="display:none">x<div>y</div>z</div>b') === "ab");
  check("markup kept as written", anki.forDevice('<P Class=x>1 &lt; 2 & 3<br/></P>') === '<P Class=x>1 &lt; 2 & 3<br/></p>');
  check("a > in an attribute", anki.forDevice('<b title="a>b">x</b>') === '<b title="a>b">x</b>');
}

async function compare(SQL, name) {
  const apkg = await anki.openApkg(new Uint8Array(fs.readFileSync(path.join(FIXTURES, `${name}.apkg`))), { SQL, fzstd });
  const collection = anki.loadCollection(apkg.db);
  const decks = anki.listDecks(apkg.db, collection);
  const rgba = fs.readFileSync(path.join(FIXTURES, "wide.rgba"));
  // The pages decode in the browser; the browser suite covers that.
  const decode = async (data, file) => (file.startsWith("wide.png") ? { rgba, w: 613, h: 401 } : null);
  for (const deckName of ["Vocab", "Grammar"]) {
    const label = (what) => `${name}/${deckName}: ${what}`;
    const deck = decks.find((d) => d.name === deckName);
    check(label("found"), deck !== undefined);
    if (!deck) continue;
    const made = parse(Buffer.concat((await anki.deckFile(apkg, collection, deck, decode)).parts));
    const ref = parse(fs.readFileSync(path.join(FIXTURES, `${deckName}.deck`)));
    check(label("whole"), made.ended && ref.ended);
    check(label("deck"), made.json.id === ref.json.id && made.json.name === ref.json.name && made.json.cards === ref.json.cards,
          `${JSON.stringify(made.json)} vs ${JSON.stringify(ref.json)}`);
    check(label("cards in order"), made.ids === ref.ids);
    check(label("progress"), made.states.equals(ref.states), `${made.states.toString("hex")} vs ${ref.states.toString("hex")}`);
    check(label("css"), same(sorted(made.css), sorted(ref.css)), `${JSON.stringify(made.css)} vs ${JSON.stringify(ref.css)}`);
    check(label("own notes"), same(sorted(made.own), sorted(ref.own)));
    check(label("same cards"), same([...made.sides.keys()], [...ref.sides.keys()]));
    for (const [id, sides] of ref.sides) {
      const mine = made.sides.get(id) || [];
      sides.forEach((side, k) => check(label(`card ${id} ${k ? "back" : "front"}`), plainHint(mine[k]) === plainHint(side),
                                       `\n      js: ${JSON.stringify(mine[k])}\n      py: ${JSON.stringify(side)}`));
    }
    for (const [file, bits] of ref.pictures) {
      if (!file.startsWith("wide.png")) continue;
      const mine = made.pictures.get(file);
      let differ = 0;
      if (mine && mine.length === bits.length) {
        for (let i = 0; i < bits.length; i++) for (let x = mine[i] ^ bits[i]; x; x &= x - 1) differ++;
      } else differ = Infinity;
      check(label(`picture ${file}`), differ <= bits.length * 8 * 0.002, `${differ} dots differ`);
    }
  }
  apkg.db.close();
}

(async () => {
  console.log("anki-core");
  unitChecks();
  if (!fs.existsSync(path.join(FIXTURES, "test.apkg"))) {
    console.log("  skip the comparison: run test/gen_references.py with the anki package and MATCHA_ANKI_SERVER");
  } else {
    for (const [name, stem] of JSON.parse(fs.readFileSync(path.join(FIXTURES, "stems.json"), "utf8"))) {
      check(`file name of ${JSON.stringify(name.slice(0, 20))}`, anki.fileStem(name) === stem, anki.fileStem(name));
    }
    const SQL = await initSqlJs({ locateFile: (f) => path.join(ROOT, "js", "vendor", "sqljs", f) });
    await compare(SQL, "test");
    await compare(SQL, "test-legacy");
  }
  if (failures) { console.error(`${failures} failure(s)`); process.exit(1); }
  console.log("all passed");
})();
