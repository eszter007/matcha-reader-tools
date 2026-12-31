/* Anki deck package (.apkg) -> deck files for the reader's Flashcards plugin.
 *
 * Renders each card the way Anki does, then leaves out what an e-ink reader cannot use. The file is
 * the one the Anki add-on "Sync with Flashcards Plugin" writes; its format is described in
 * matcha-anki-server, addon/flashcards_plugin_sync/deck_file.py, and test/node/anki.cjs compares
 * the two.
 *
 * Needs sql.js (initSqlJs) and fzstd, passed in by the caller.
 */
"use strict";

/* ------------------------------------------------------------------ package */

/* Smallest protobuf reader: the fields of one message, as {fieldNumber: [values]}. Length-delimited
 * values are Uint8Array; varints are Numbers (safe for the small values read here). */
function protoFields(bytes) {
  const out = {};
  let i = 0;
  const varint = () => {
    let v = 0, mul = 1, b;
    do {
      b = bytes[i++];
      v += (b & 0x7f) * mul;
      mul *= 128;
    } while (b & 0x80);
    return v;
  };
  while (i < bytes.length) {
    const key = varint();
    const field = Math.floor(key / 8), wire = key & 7;
    let value;
    if (wire === 0) value = varint();
    else if (wire === 2) { const len = varint(); value = bytes.subarray(i, i + len); i += len; }
    else if (wire === 1) { value = bytes.subarray(i, i + 8); i += 8; }
    else if (wire === 5) { value = bytes.subarray(i, i + 4); i += 4; }
    else throw new Error(`Unsupported protobuf wire type ${wire}`);
    (out[field] = out[field] || []).push(value);
  }
  return out;
}

const UTF8 = new TextDecoder("utf-8");
const protoString = (fields, n) => (fields[n] ? UTF8.decode(fields[n][0]) : "");

/* Opens an .apkg: { db, media: Map(name -> zip entry name), compressedMedia }.
 * deps: { SQL (from initSqlJs), fzstd }. */
async function openApkg(bytes, deps) {
  const zip = new ZipReader(bytes);
  const has = (name) => zip.findEntry(name) !== null;
  let dbBytes, modern = false;
  if (has("collection.anki21b")) {
    dbBytes = deps.fzstd.decompress(await zip.readEntryByName("collection.anki21b"));
    modern = true;
  } else if (has("collection.anki21")) {
    dbBytes = await zip.readEntryByName("collection.anki21");
  } else if (has("collection.anki2")) {
    dbBytes = await zip.readEntryByName("collection.anki2");
  } else {
    throw new Error("Not an Anki package: no collection inside");
  }
  // Anki's own "unicase" collation is unknown to SQLite; queries on tables declaring it fail.
  // Rewriting the stored schema text leaves the data as it is.
  let db = new deps.SQL.Database(dbBytes);
  const unicase = db.exec("SELECT count() FROM sqlite_master WHERE sql LIKE '%COLLATE unicase%'")[0].values[0][0];
  if (unicase > 0) {
    db.exec("PRAGMA writable_schema=ON; UPDATE sqlite_master SET sql=replace(sql,' COLLATE unicase','') " +
            "WHERE sql LIKE '%COLLATE unicase%'; PRAGMA writable_schema=OFF;");
    const patched = db.export();
    db.close();
    db = new deps.SQL.Database(patched);
  }

  const media = new Map();
  if (has("media")) {
    let raw = await zip.readEntryByName("media");
    if (modern) {
      // MediaEntries { repeated MediaEntry entries = 1 }, MediaEntry { name = 1; size = 2; sha1 = 3;
      // legacy_zip_filename = 255 }: the entry's file is its index in the zip unless renamed.
      raw = deps.fzstd.decompress(raw);
      (protoFields(raw)[1] || []).forEach((entry, index) => {
        const f = protoFields(entry);
        const zipName = f[255] ? String(f[255][0]) : String(index);
        media.set(protoString(f, 1), zipName);
      });
    } else {
      const map = JSON.parse(UTF8.decode(raw) || "{}");
      for (const [zipName, name] of Object.entries(map)) media.set(name, zipName);
    }
  }
  const readMedia = async (name) => {
    const zipName = media.get(name);
    if (zipName === undefined || !has(zipName)) return null;
    const data = await zip.readEntryByName(zipName);
    // The modern format compresses each file; zstd frames start with 28 B5 2F FD.
    if (modern && data.length >= 4 && data[0] === 0x28 && data[1] === 0xb5 && data[2] === 0x2f && data[3] === 0xfd) {
      return deps.fzstd.decompress(data);
    }
    return data;
  };
  return { db, readMedia, mediaNames: [...media.keys()] };
}

function rows(db, sql, params) {
  const stmt = db.prepare(sql);
  if (params) stmt.bind(params);
  const out = [];
  while (stmt.step()) out.push(stmt.get());
  stmt.free();
  return out;
}

/* Note types and decks, from either schema: { notetypes: Map(id -> {...}), decks: Map(id -> name) }.
 * Ids are kept as strings: they pass 2^53. */
function loadCollection(db) {
  const notetypes = new Map(), decks = new Map();
  const tables = new Set(rows(db, "SELECT name FROM sqlite_master WHERE type='table'").map((r) => r[0]));
  const modern = tables.has("notetypes") && rows(db, "SELECT count() FROM notetypes")[0][0] > 0;
  if (modern) {
    for (const [id, name, config] of rows(db, "SELECT CAST(id AS TEXT), name, config FROM notetypes")) {
      const f = protoFields(config);
      notetypes.set(id, { name, kind: f[1] ? f[1][0] : 0, css: protoString(f, 3), fields: [], templates: [] });
    }
    for (const [ntid, ord, name] of rows(db, "SELECT CAST(ntid AS TEXT), ord, name FROM fields ORDER BY ntid, ord")) {
      if (notetypes.has(ntid)) notetypes.get(ntid).fields[ord] = name;
    }
    for (const [ntid, ord, name, config] of
         rows(db, "SELECT CAST(ntid AS TEXT), ord, name, config FROM templates ORDER BY ntid, ord")) {
      const f = protoFields(config);
      if (notetypes.has(ntid)) notetypes.get(ntid).templates[ord] = { name, qfmt: protoString(f, 1), afmt: protoString(f, 2) };
    }
    for (const [id, name] of rows(db, "SELECT CAST(id AS TEXT), name FROM decks")) decks.set(id, name.split("\x1f").join("::"));
  } else {
    const [models, deckJson] = rows(db, "SELECT models, decks FROM col")[0];
    // Ids as JSON numbers lose precision past 2^53: quote them before parsing.
    const quoteIds = (text) => text.replace(/("(?:id|did|mid)"\s*:\s*)(-?\d+)/g, '$1"$2"');
    for (const [id, m] of Object.entries(JSON.parse(quoteIds(models)))) {
      const fields = [], templates = [];
      for (const fl of m.flds || []) fields[fl.ord] = fl.name;
      for (const t of m.tmpls || []) templates[t.ord] = { name: t.name, qfmt: t.qfmt || "", afmt: t.afmt || "" };
      notetypes.set(id, { name: m.name, kind: m.type || 0, css: m.css || "", fields, templates });
    }
    for (const [id, d] of Object.entries(JSON.parse(quoteIds(deckJson)))) decks.set(id, d.name);
  }
  return { notetypes, decks };
}

/* ------------------------------------------------------------------ rendering (Anki's template.rs) */

function escapeAttr(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/* Anki's "is this field empty" for {{#Field}}: only whitespace, <br> and <div> tags. */
function fieldIsEmpty(text) {
  return /^(?:\s|<\/?(?:br|div)\s*\/?>)*$/i.test(text);
}

function htmlToTextLine(html) {
  return decodeEntities(html.replace(/<br\s*\/?>|<\/?div[^>]*>/gi, " ").replace(/<[^>]*>/g, ""))
    .replace(/\s+/g, " ").trim();
}

const FURIGANA_RE = / ?([^ >]+?)\[(.+?)\]/g;
function furigana(text, mode) {
  return text.replace(/&nbsp;/g, " ").replace(FURIGANA_RE, (m, base, reading) => {
    if (reading.startsWith("sound:")) return m;
    if (mode === "kana") return reading;
    if (mode === "kanji") return base;
    return `<ruby><rb>${base}</rb><rt>${reading}</rt></ruby>`;
  });
}

/* {{c1::text::hint}}, nested clozes included. `ord` is the card's cloze number (1-based). */
function renderCloze(text, ord, answer) {
  let out = "", i = 0;
  const parse = (stopAtClose) => {
    let buf = "";
    while (i < text.length) {
      if (text.startsWith("{{c", i)) {
        const m = /^\{\{c(\d+)::/.exec(text.slice(i, i + 12));
        if (m) {
          i += m[0].length;
          const n = Number(m[1]);
          const inner = parse(true);
          if (inner !== null) buf += clozeSpan(n, inner, ord, answer);
          continue;
        }
      }
      if (stopAtClose && text.startsWith("}}", i)) { i += 2; return buf; }
      buf += text[i++];
    }
    return stopAtClose ? null : buf;  // an unclosed cloze is left out, as Anki does
  };
  out = parse(false);
  return out;
}

function clozeSpan(n, inner, ord, answer) {
  // inner is "text" or "text::hint" (the hint after the last top-level "::").
  const split = inner.indexOf("::");
  const content = split >= 0 ? inner.slice(0, split) : inner;
  const hint = split >= 0 ? inner.slice(split + 2) : "";
  if (n !== ord) return `<span class="cloze-inactive" data-ordinal="${n}">${content}</span>`;
  if (answer) return `<span class="cloze" data-ordinal="${n}">${content}</span>`;
  return `<span class="cloze" data-cloze="${escapeAttr(content)}" data-ordinal="${n}">[${hint || "..."}]</span>`;
}

function clozeNumbers(text) {
  const out = new Set();
  for (const m of text.matchAll(/\{\{c(\d+)::/g)) out.add(Number(m[1]));
  return out;
}

function applyFilter(name, value, fieldName, ctx) {
  switch (name) {
    case "text": return htmlToTextLine(value);
    case "furigana": return furigana(value, "ruby");
    case "kana": return furigana(value, "kana");
    case "kanji": return furigana(value, "kanji");
    case "cloze": return renderCloze(value, ctx.clozeOrd, ctx.answer);
    case "cloze-only": {
      // Only the card's own clozes, their text joined.
      const parts = [];
      const re = new RegExp(`\\{\\{c${ctx.clozeOrd}::(.*?)(?:::.*?)?\\}\\}`, "g");
      for (const m of value.matchAll(re)) parts.push(m[1]);
      return parts.join(", ");
    }
    case "hint": {
      if (fieldIsEmpty(value)) return "";
      const id = `hint${ctx.hintCount++}`;
      return `\n<a class=hint href="#"\nonclick="this.style.display='none';\n` +
             `document.getElementById('${id}').style.display='block';\nreturn false;" draggable=false>\n` +
             `${fieldName}</a>\n<div id="${id}" class=hint style="display: none">${value}</div>\n`;
    }
    default:
      if (name.startsWith("tts")) return "";
      return value;  // an add-on's filter: the field as it is
  }
}

/* One side of a card. ctx: { fields: Map(name -> html), special, clozeOrd, answer, frontSide }. */
function renderTemplate(template, ctx) {
  const tokens = [];
  let i = 0;
  while (i < template.length) {
    const open = template.indexOf("{{", i);
    if (open < 0) { tokens.push({ text: template.slice(i) }); break; }
    const close = template.indexOf("}}", open + 2);
    if (close < 0) { tokens.push({ text: template.slice(i) }); break; }
    if (open > i) tokens.push({ text: template.slice(i, open) });
    tokens.push({ tag: template.slice(open + 2, close).trim() });
    i = close + 2;
  }
  let pos = 0;
  const lookup = (name) => {
    if (ctx.fields.has(name)) return ctx.fields.get(name);
    if (name in ctx.special) return ctx.special[name];
    return null;
  };
  const renderUntil = (endName) => {
    let out = "";
    while (pos < tokens.length) {
      const t = tokens[pos++];
      if (t.text !== undefined) { out += t.text; continue; }
      const tag = t.tag;
      if (tag.startsWith("/")) {
        if (tag.slice(1).trim() === endName) return out;
        continue;
      }
      if (tag.startsWith("#") || tag.startsWith("^")) {
        const name = tag.slice(1).trim();
        const value = lookup(name);
        const shown = value !== null && !fieldIsEmpty(value);
        const inner = renderUntil(name);
        if (shown === tag.startsWith("#")) out += inner;
        continue;
      }
      if (tag === "FrontSide") { out += ctx.answer ? ctx.frontSide : ""; continue; }
      const parts = tag.split(":");
      const fieldName = parts.pop().trim();
      const filters = parts.map((p) => p.trim());
      if (filters.includes("type")) {
        out += `[[type:${filters.filter((f) => f !== "type").map((f) => f + ":").join("")}${fieldName}]]`;
        continue;
      }
      let value = lookup(fieldName);
      if (value === null) continue;  // unknown field
      for (let k = filters.length - 1; k >= 0; k--) value = applyFilter(filters[k], value, fieldName, ctx);
      out += value;
    }
    return out;
  };
  return renderUntil(null);
}

/* Question and answer HTML for one card, as Anki renders them (without the <style> Anki prepends). */
function renderCard(card, note, nt, deckName) {
  const template = nt.kind === 1 ? nt.templates[0] : nt.templates[card.ord];
  if (!template) return null;
  const fields = new Map();
  nt.fields.forEach((name, k) => fields.set(name, note.fields[k] || ""));
  const tags = note.tags.trim().split(/\s+/).filter(Boolean).join(" ");
  const special = {
    Tags: tags, Type: nt.name, Deck: deckName, Subdeck: deckName.split("::").pop(),
    Card: template.name, CardFlag: card.flags & 7 ? `flag${card.flags & 7}` : "",
  };
  const base = { fields, special, clozeOrd: card.ord + 1, hintCount: 0 };
  if (nt.kind === 1 && ![...fields.values()].some((v) => clozeNumbers(v).has(card.ord + 1))) {
    const notice = `<div>No cloze \u2068${card.ord + 1}\u2069 found on card.\nPlease either add a cloze deletion, or ` +
      "use the Empty Cards tool.<br><a href='https://docs.ankiweb.net/templates/errors.html#no-cloze-filter-on-" +
      "cloze-note-type'>More information</a></div>";
    return { question: notice, answer: notice };
  }
  const question = renderTemplate(template.qfmt, { ...base, answer: false });
  const answer = renderTemplate(template.afmt, { ...base, answer: true, frontSide: question });
  return { question, answer };
}

const TYPE_IN_RE = /\[\[type:(?:[^\]:]*:)?([^\]]+)\]\]/g;
/* The reader has no typing box: the front leaves it out, the back shows the expected answer. */
function typeIn(html, fields, answer) {
  return html.replace(TYPE_IN_RE, (m, name) => {
    name = name.trim();
    return answer && fields.has(name) ? `<code id="typeans">${fields.get(name)}</code>` : "";
  });
}

// The HTML 4 entities.
const ENTITIES = {
  AElig: "\u00c6", Aacute: "\u00c1", Acirc: "\u00c2", Agrave: "\u00c0", Alpha: "\u0391", Aring: "\u00c5",
  Atilde: "\u00c3", Auml: "\u00c4", Beta: "\u0392", Ccedil: "\u00c7", Chi: "\u03a7", Dagger: "\u2021",
  Delta: "\u0394", ETH: "\u00d0", Eacute: "\u00c9", Ecirc: "\u00ca", Egrave: "\u00c8", Epsilon: "\u0395",
  Eta: "\u0397", Euml: "\u00cb", Gamma: "\u0393", Iacute: "\u00cd", Icirc: "\u00ce", Igrave: "\u00cc",
  Iota: "\u0399", Iuml: "\u00cf", Kappa: "\u039a", Lambda: "\u039b", Mu: "\u039c", Ntilde: "\u00d1", Nu: "\u039d",
  OElig: "\u0152", Oacute: "\u00d3", Ocirc: "\u00d4", Ograve: "\u00d2", Omega: "\u03a9", Omicron: "\u039f",
  Oslash: "\u00d8", Otilde: "\u00d5", Ouml: "\u00d6", Phi: "\u03a6", Pi: "\u03a0", Prime: "\u2033", Psi: "\u03a8",
  Rho: "\u03a1", Scaron: "\u0160", Sigma: "\u03a3", THORN: "\u00de", Tau: "\u03a4", Theta: "\u0398",
  Uacute: "\u00da", Ucirc: "\u00db", Ugrave: "\u00d9", Upsilon: "\u03a5", Uuml: "\u00dc", Xi: "\u039e",
  Yacute: "\u00dd", Yuml: "\u0178", Zeta: "\u0396", aacute: "\u00e1", acirc: "\u00e2", acute: "\u00b4",
  aelig: "\u00e6", agrave: "\u00e0", alefsym: "\u2135", alpha: "\u03b1", amp: "\u0026", and: "\u2227",
  ang: "\u2220", aring: "\u00e5", asymp: "\u2248", atilde: "\u00e3", auml: "\u00e4", bdquo: "\u201e",
  beta: "\u03b2", brvbar: "\u00a6", bull: "\u2022", cap: "\u2229", ccedil: "\u00e7", cedil: "\u00b8",
  cent: "\u00a2", chi: "\u03c7", circ: "\u02c6", clubs: "\u2663", cong: "\u2245", copy: "\u00a9", crarr: "\u21b5",
  cup: "\u222a", curren: "\u00a4", dArr: "\u21d3", dagger: "\u2020", darr: "\u2193", deg: "\u00b0",
  delta: "\u03b4", diams: "\u2666", divide: "\u00f7", eacute: "\u00e9", ecirc: "\u00ea", egrave: "\u00e8",
  empty: "\u2205", emsp: "\u2003", ensp: "\u2002", epsilon: "\u03b5", equiv: "\u2261", eta: "\u03b7",
  eth: "\u00f0", euml: "\u00eb", euro: "\u20ac", exist: "\u2203", fnof: "\u0192", forall: "\u2200",
  frac12: "\u00bd", frac14: "\u00bc", frac34: "\u00be", frasl: "\u2044", gamma: "\u03b3", ge: "\u2265",
  gt: "\u003e", hArr: "\u21d4", harr: "\u2194", hearts: "\u2665", hellip: "\u2026", iacute: "\u00ed",
  icirc: "\u00ee", iexcl: "\u00a1", igrave: "\u00ec", image: "\u2111", infin: "\u221e", int: "\u222b",
  iota: "\u03b9", iquest: "\u00bf", isin: "\u2208", iuml: "\u00ef", kappa: "\u03ba", lArr: "\u21d0",
  lambda: "\u03bb", lang: "\u2329", laquo: "\u00ab", larr: "\u2190", lceil: "\u2308", ldquo: "\u201c",
  le: "\u2264", lfloor: "\u230a", lowast: "\u2217", loz: "\u25ca", lrm: "\u200e", lsaquo: "\u2039",
  lsquo: "\u2018", lt: "\u003c", macr: "\u00af", mdash: "\u2014", micro: "\u00b5", middot: "\u00b7",
  minus: "\u2212", mu: "\u03bc", nabla: "\u2207", nbsp: "\u00a0", ndash: "\u2013", ne: "\u2260", ni: "\u220b",
  not: "\u00ac", notin: "\u2209", nsub: "\u2284", ntilde: "\u00f1", nu: "\u03bd", oacute: "\u00f3",
  ocirc: "\u00f4", oelig: "\u0153", ograve: "\u00f2", oline: "\u203e", omega: "\u03c9", omicron: "\u03bf",
  oplus: "\u2295", or: "\u2228", ordf: "\u00aa", ordm: "\u00ba", oslash: "\u00f8", otilde: "\u00f5",
  otimes: "\u2297", ouml: "\u00f6", para: "\u00b6", part: "\u2202", permil: "\u2030", perp: "\u22a5",
  phi: "\u03c6", pi: "\u03c0", piv: "\u03d6", plusmn: "\u00b1", pound: "\u00a3", prime: "\u2032", prod: "\u220f",
  prop: "\u221d", psi: "\u03c8", quot: "\u0022", rArr: "\u21d2", radic: "\u221a", rang: "\u232a", raquo: "\u00bb",
  rarr: "\u2192", rceil: "\u2309", rdquo: "\u201d", real: "\u211c", reg: "\u00ae", rfloor: "\u230b", rho: "\u03c1",
  rlm: "\u200f", rsaquo: "\u203a", rsquo: "\u2019", sbquo: "\u201a", scaron: "\u0161", sdot: "\u22c5",
  sect: "\u00a7", shy: "\u00ad", sigma: "\u03c3", sigmaf: "\u03c2", sim: "\u223c", spades: "\u2660", sub: "\u2282",
  sube: "\u2286", sum: "\u2211", sup: "\u2283", sup1: "\u00b9", sup2: "\u00b2", sup3: "\u00b3", supe: "\u2287",
  szlig: "\u00df", tau: "\u03c4", there4: "\u2234", theta: "\u03b8", thetasym: "\u03d1", thinsp: "\u2009",
  thorn: "\u00fe", tilde: "\u02dc", times: "\u00d7", trade: "\u2122", uArr: "\u21d1", uacute: "\u00fa",
  uarr: "\u2191", ucirc: "\u00fb", ugrave: "\u00f9", uml: "\u00a8", upsih: "\u03d2", upsilon: "\u03c5",
  uuml: "\u00fc", weierp: "\u2118", xi: "\u03be", yacute: "\u00fd", yen: "\u00a5", yuml: "\u00ff", zeta: "\u03b6",
  zwj: "\u200d", zwnj: "\u200c"
};

function decodeEntities(text) {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]*);/g, (m, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, body) ? ENTITIES[body] : m;
  });
}

/* ------------------------------------------------------------------ what the reader can use */

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const DROP_TAGS = new Set(["button", "input", "select", "textarea", "label", "audio", "video", "iframe", "canvas",
                           "object", "embed", "noscript", "template", "dialog"]);
const ICON_CLASSES = new Set(["material-icons", "material-symbols-outlined", "material-icons-outlined", "fa", "fas",
                              "far", "glyphicon"]);
const HIDDEN_RE = /display\s*:\s*none|visibility\s*:\s*hidden/i;
const EMPTY_BOX_RE = /<(div|span|p|li|ul|ol|a|small|fieldset|form|nav)\b[^>]*>\s*<\/\1>/gi;
const TAG_RE = /<([a-zA-Z][^\s\/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/y;
const ATTR_RE = /([^\s=\/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/g;

function tagAttrs(text) {
  const out = new Map();
  for (const m of text.matchAll(ATTR_RE)) {
    out.set(m[1].toLowerCase(), decodeEntities(m[2] ?? m[3] ?? m[4] ?? ""));
  }
  return out;
}

function isDropped(tag, attrs) {
  if (DROP_TAGS.has(tag) || HIDDEN_RE.test(attrs.get("style") || "") || attrs.has("hidden")) return true;
  if ((attrs.get("class") || "").split(/\s+/).some((c) => ICON_CLASSES.has(c))) return true;
  // A link with no target only runs a script.
  return tag === "a" && !(attrs.get("href") || "").trim() && attrs.has("onclick");
}

/* Without controls, icons, script-only links, media players and hidden elements. */
function forDevice(html) {
  let out = "", i = 0;
  const skip = [];  // open tags of the element being left out, innermost last
  const keep = (text) => { if (!skip.length) out += text; };
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) { keep(html.slice(i)); break; }
    keep(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    const close = /^<\/([a-zA-Z][^\s\/>]*)[^>]*>/.exec(html.slice(lt, lt + 200));
    if (close) {
      const tag = close[1].toLowerCase();
      if (!skip.length) out += `</${tag}>`;
      else if (skip.includes(tag)) while (skip.length && skip.pop() !== tag);
      i = lt + close[0].length;
      continue;
    }
    TAG_RE.lastIndex = lt;
    const open = TAG_RE.exec(html);
    if (!open) { keep("<"); i = lt + 1; continue; }
    const tag = open[1].toLowerCase();
    i = lt + open[0].length;
    if (skip.length || isDropped(tag, tagAttrs(open[2]))) {
      if (!VOID.has(tag) && !open[0].endsWith("/>")) skip.push(tag);
      continue;
    }
    out += open[0];
    if (tag === "style") {
      const end = html.toLowerCase().indexOf("</style", i);
      out += html.slice(i, end < 0 ? html.length : end);
      i = end < 0 ? html.length : end;
    }
  }
  for (;;) {  // nested empty boxes go from the inside out
    const shorter = out.replace(EMPTY_BOX_RE, "");
    if (shorter === out) return out.replace(/\n\s*\n+/g, "\n");
    out = shorter;
  }
}

const DROPPED_AT = ["@font-face", "@import", "@keyframes", "@-webkit-keyframes", "@charset", "@page", "@supports"];

/* [head, body] at the top level of a style sheet; body is null for a statement like @import. */
function cssBlocks(css) {
  const out = [];
  let i = 0;
  while (i < css.length) {
    const brace = css.indexOf("{", i), semi = css.indexOf(";", i);
    if (brace < 0) break;
    if (semi >= 0 && semi < brace && css.slice(i, semi).trim().startsWith("@")) {
      out.push([css.slice(i, semi).trim(), null]);
      i = semi + 1;
      continue;
    }
    let depth = 1, j = brace + 1;
    for (; j < css.length && depth; j++) depth += css[j] === "{" ? 1 : css[j] === "}" ? -1 : 0;
    out.push([css.slice(i, brace).trim(), css.slice(brace + 1, j - 1)]);
    i = j;
  }
  return out;
}

const withoutComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");

/* Only the rules that can apply to this card. */
function trimCss(css, html) {
  const names = { ".": new Set(["card"]), "#": new Set() };
  const value = "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s\"'>]+))";
  for (const m of html.matchAll(new RegExp("\\bclass" + value, "gi"))) {
    for (const c of (m[1] || m[2] || m[3] || "").split(/\s+/)) if (c) names["."].add(c);
  }
  for (const m of html.matchAll(new RegExp("\\bid" + value, "gi"))) names["#"].add((m[1] || m[2] || m[3] || "").trim());
  const keeps = (selector) => [...selector.replace(/:not\([^)]*\)/g, "").matchAll(/([.#])(-?[_a-zA-Z][\p{L}\p{N}_-]*)/gu)]
    .every((m) => names[m[1]].has(m[2]));
  const walk = (text) => {
    let out = "";
    for (const [head, body] of cssBlocks(text)) {
      if (body === null || DROPPED_AT.some((at) => head.toLowerCase().startsWith(at))) continue;
      if (head.startsWith("@")) {
        const inner = walk(body);
        if (inner) out += `${head}{${inner}}`;
        continue;
      }
      const kept = head.split(",").map((s) => s.trim()).filter((s) => s && keeps(s));
      const rules = body.split(/\s+/).filter(Boolean).join(" ");
      if (kept.length && rules) out += `${kept.join(",")}{${rules}}`;
    }
    return out;
  };
  return walk(withoutComments(css));
}

/* ------------------------------------------------------------------ pictures */

const CSS_PX = 1.46;  // CSS px to the reader's px
const PICTURE_MAX = [380, 320];
const IMG_RE = /<img\b[^>]*>/gi;
const SRC_RE = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^"'\s>]+))/i;

const srcOf = (tag) => { const m = SRC_RE.exec(tag); return m ? m[1] ?? m[2] ?? m[3] : ""; };
const imageNames = (html) => (html.match(IMG_RE) || []).map(srcOf).filter(Boolean);

function declarations(text) {
  const out = {};
  for (const part of text.split(";")) {
    const at = part.indexOf(":");
    if (at >= 0) out[part.slice(0, at).trim().toLowerCase()] = part.slice(at + 1).trim();
  }
  return out;
}

function px(value) {
  const m = /^\s*([\d.]+)\s*(px)?\s*(!important)?\s*$/.exec(value || "");
  return m ? Number(m[1]) : 0;
}

function fitPicture(w, h, maxW = PICTURE_MAX[0], maxH = PICTURE_MAX[1]) {
  const tw = Math.max(1, Math.min(maxW, Math.floor(w * maxH / Math.max(h, 1)), w));
  return [tw, Math.max(1, Math.min(Math.floor(h * tw / w), maxH))];
}

/* Adds "#w<width>" to the src of each picture that CSS px draw narrower than it is. */
async function sizedImages(html, css, sizeOf) {
  const cssImg = {};
  for (const [head, body] of cssBlocks(withoutComments(css))) {
    if (body === null || head.startsWith("@")) continue;
    if (head.split(",").some((s) => s.trim() === "img" || s.trim().endsWith(" img"))) Object.assign(cssImg, declarations(body));
  }
  let out = "", last = 0;
  for (const m of html.matchAll(IMG_RE)) {
    const tag = m[0], src = srcOf(tag);
    if (!src || src.includes("#")) continue;
    const attrs = tagAttrs(tag.slice(4, -1));
    const style = { ...cssImg, ...declarations(attrs.get("style") || "") };
    const wantW = px(style.width) || px(attrs.get("width")), wantH = px(style.height) || px(attrs.get("height"));
    const maxW = px(style["max-width"]);
    if (!wantW && !wantH && !maxW) continue;
    const size = await sizeOf(src);
    let w = wantW ? Math.floor(wantW * CSS_PX)
      : wantH && size ? Math.floor(size[0] * Math.floor(wantH * CSS_PX) / size[1]) : null;
    if (maxW) w = Math.min(w ?? (size ? size[0] : Infinity), Math.floor(maxW * CSS_PX));
    if (w === null || (size && Math.max(1, w) >= size[0])) continue;
    const s = SRC_RE.exec(tag);
    const end = m.index + s.index + s[0].length - (s[3] === undefined ? 1 : 0);
    out += html.slice(last, end) + `#w${Math.max(1, w)}`;
    last = end;
  }
  return out + html.slice(last);
}

/* Average of the source pixels each target pixel covers, one direction. */
function boxScale(src, w, h, tw) {
  const out = new Uint8Array(tw * h), scale = w / tw;
  for (let x = 0; x < tw; x++) {
    const from = Math.floor(x * scale + 0.5), to = Math.max(Math.floor((x + 1) * scale + 0.5), from + 1);
    for (let y = 0; y < h; y++) {
      let sum = 0;
      for (let i = from; i < to; i++) sum += src[y * w + i];
      out[y * tw + x] = Math.floor(sum / (to - from) + 0.5);
    }
  }
  return out;
}

function transpose(src, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[x * h + y] = src[y * w + x];
  return out;
}

const BAYER = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];

/* RGBA on white -> the reader's picture: u16 width, u16 height, rows of bits, set = ink. */
function pictureBits(rgba, w, h, tw, th) {
  let gray = new Uint8Array(w * h);
  for (let i = 0; i < gray.length; i++) {
    gray[i] = (rgba[i * 4] * 19595 + rgba[i * 4 + 1] * 38470 + rgba[i * 4 + 2] * 7471 + 0x8000) >> 16;
  }
  if (tw !== w) gray = boxScale(gray, w, h, tw);
  if (th !== h) gray = transpose(boxScale(transpose(gray, tw, h), h, tw, th), th, tw);
  const row = (tw + 7) >> 3;
  const out = new Uint8Array(4 + row * th);
  out.set([tw & 255, tw >> 8, th & 255, th >> 8]);
  for (let y = 0; y < th; y++) {
    for (let x = 0; x < tw; x++) {
      if (gray[y * tw + x] < BAYER[y & 3][x & 3] * 16 + 8) out[4 + y * row + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ decks */

/* Decks with their card counts, subdecks included and suspended cards left out: [{ id, name, cards }], sorted by name. */
function listDecks(db, collection) {
  const counts = new Map();
  for (const [did, odid, n] of rows(db, "SELECT CAST(did AS TEXT), CAST(odid AS TEXT), count() FROM cards WHERE queue != -1 GROUP BY did, odid")) {
    const home = odid !== "0" ? odid : did;
    counts.set(home, (counts.get(home) || 0) + n);
  }
  // A package may list only the decks that hold cards; Anki makes their parents on import. Those
  // get a stable id from their name (64-bit FNV-1a), far from Anki's timestamp-sized ids.
  const known = new Set(collection.decks.values());
  for (const name of [...known]) {
    const parts = name.split("::");
    for (let k = 1; k < parts.length; k++) {
      const parent = parts.slice(0, k).join("::");
      if (known.has(parent)) continue;
      known.add(parent);
      let h = 0xcbf29ce484222325n;
      for (const b of new TextEncoder().encode(parent)) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
      collection.decks.set(h.toString(), parent);
    }
  }
  const out = [];
  for (const [id, name] of collection.decks) {
    let cards = 0;
    for (const [did, n] of counts) {
      const dname = collection.decks.get(did);
      if (dname === name || (dname && dname.startsWith(name + "::"))) cards += n;
    }
    if (cards > 0) out.push({ id, name, cards });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const EPOCH_DAY = Date.UTC(2020, 0, 1) / 86400000;
/* The local day of a time in ms, counted from 2020-01-01 as the reader counts. */
function dayOf(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000 - EPOCH_DAY;
}

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

/* 24 bytes of progress for each studied card, sorted by card. A package exported without
 * "Include scheduling information" has none. */
function progressRecords(db, cards, now) {
  const studied = cards.filter((c) => c.type !== 0);
  if (!studied.length) return new Uint8Array(0);
  const last = new Map(rows(db, "SELECT CAST(cid AS TEXT), max(id) FROM revlog WHERE ease > 0 GROUP BY cid"));
  const start = dayOf(rows(db, "SELECT crt FROM col")[0][0] * 1000);
  const today = dayOf(now);
  studied.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  const out = new DataView(new ArrayBuffer(studied.length * 24));
  studied.forEach((c, k) => {
    let memory = {};
    try { memory = JSON.parse(c.data || "{}"); } catch (e) { /* an add-on's own data */ }
    const due = c.odid !== "0" && c.odue ? c.odue : c.due;
    // Between learning steps Anki keeps a time, not a day.
    const day = clamp(c.type === 1 || due > 1000000 ? today : start + due, 0, 0xffff);
    const seen = last.has(c.id) ? dayOf(last.get(c.id)) : day - c.ivl;
    const at = k * 24;
    out.setBigUint64(at, BigInt(c.id), true);
    out.setFloat32(at + 8, memory.s || Math.max(c.ivl, 1), true);
    out.setFloat32(at + 12, clamp(memory.d || 5, 1, 10), true);
    out.setUint16(at + 16, day, true);
    out.setUint16(at + 18, clamp(seen, 0, today), true);
    out.setUint16(at + 20, clamp(c.reps, 1, 0xffff), true);
    out.setUint8(at + 22, Math.min(c.lapses, 255));
  });
  return new Uint8Array(out.buffer);
}

/* A deck's name as a file name every SD card takes. */
function fileStem(name) {
  let stem = name.split("::").join(" - ").replace(/[\u0000-\u001f<>:"/\\|?*]+/g, " ")
    .split(/\s+/).filter(Boolean).join(" ").replace(/^\.+/, "");
  const enc = new TextEncoder();
  while (enc.encode(stem).length > 100) stem = [...stem].slice(0, -1).join("");
  return stem.replace(/[. ]+$/, "") || "deck";
}

function fnv32(bytes) {
  let h = 0x811c9dc5;
  for (const b of bytes) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}

function concatBytes(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const SIDE_CHUNK_BYTES = 64 * 1024;

/* A package's file for a src as a card's HTML writes it: "Tom &amp; Jerry.jpg", "a%20b.jpg". */
async function mediaFor(apkg, name) {
  const plain = decodeEntities(name);
  let unquoted = plain;
  try { unquoted = decodeURIComponent(plain); } catch (e) { /* a % that is only a % */ }
  for (const written of new Set([name, plain, unquoted])) {
    const data = await apkg.readMedia(written);
    if (data) return data;
  }
  return null;
}

/* One deck's file, subdecks included and suspended cards left out: { parts: [Uint8Array], cards,
 * studied, images, imagesMissing }.
 * decodePicture(bytes, name) -> Promise<{ rgba, w, h } | null>, transparency on white. */
async function deckFile(apkg, collection, deck, decodePicture, { onProgress, now = Date.now() } = {}) {
  const enc = new TextEncoder();
  const parts = [enc.encode("FCD1")];
  const put = (kind, data) => {
    const head = new DataView(new ArrayBuffer(5));
    head.setUint8(0, kind);
    head.setUint32(1, data.length, true);
    parts.push(new Uint8Array(head.buffer), data);
  };
  const putJson = (kind, value) => put(kind, enc.encode(JSON.stringify(value)));

  const names = collection.decks;
  const inDeck = (did) => {
    const n = names.get(did);
    return n !== undefined && (n === deck.name || n.startsWith(deck.name + "::"));
  };
  const cards = rows(apkg.db, "SELECT CAST(id AS TEXT), CAST(nid AS TEXT), CAST(did AS TEXT), CAST(odid AS TEXT), ord, flags, " +
                     "type, due, odue, ivl, reps, lapses, data FROM cards WHERE queue != -1 ORDER BY due, ord, id")
    .map(([id, nid, did, odid, ord, flags, type, due, odue, ivl, reps, lapses, data]) =>
      ({ id, nid, did, odid, ord, flags, type, due, odue, ivl, reps, lapses, data }))
    .filter((c) => inDeck(c.did) || inDeck(c.odid));

  putJson(1, { id: deck.id, name: deck.name, created: now, source: "apkg", taken: 0, cards: cards.length });
  const ids = new DataView(new ArrayBuffer(cards.length * 17));
  cards.forEach((c, k) => {
    ids.setBigUint64(k * 17, BigInt(c.id), true);
    ids.setBigUint64(k * 17 + 8, BigInt(c.nid), true);
  });
  put(3, new Uint8Array(ids.buffer));
  const progress = progressRecords(apkg.db, cards, now);
  put(4, progress);

  // The last picture stays decoded: its size is asked for just before its bits.
  const sizes = new Map();
  const sizeOf = async (name) => {
    if (!sizes.has(name)) {
      const data = await mediaFor(apkg, name);
      const p = data && await decodePicture(data, name);
      sizes.set(name, p ? fitPicture(p.w, p.h) : null);
    }
    return sizes.get(name);
  };

  const noteStmt = apkg.db.prepare("SELECT CAST(mid AS TEXT), tags, flds FROM notes WHERE id = ?");
  const css = new Set(), pictures = new Set();
  let chunk = [], chunkCards = 0, chunkBytes = 0, own = [];
  const closeChunk = () => {
    if (!chunkCards) return;
    const count = new Uint8Array(4);
    new DataView(count.buffer).setUint32(0, chunkCards, true);
    put(2, concatBytes([count, ...chunk]));
    chunk = []; chunkCards = 0; chunkBytes = 0;
  };
  for (const [k, card] of cards.entries()) {
    if (onProgress && k % 50 === 0) await onProgress(k, cards.length, "cards");
    noteStmt.bind([card.nid]);
    const [mid, tags, flds] = noteStmt.step() ? noteStmt.get() : [];
    noteStmt.reset();
    const nt = mid === undefined ? null : collection.notetypes.get(mid);
    if (!nt) continue;
    const note = { fields: flds.split("\x1f"), tags };
    const fields = new Map(nt.fields.map((name, f) => [name, note.fields[f] || ""]));
    if (nt.name === "Matcha sentence") {  // the plugin lays these out itself
      own.push({ id: card.id, fields: Object.fromEntries(fields) });
      continue;
    }
    const home = card.odid !== "0" ? card.odid : card.did;
    const rendered = renderCard(card, note, nt, names.get(home) || deck.name);
    if (!rendered) continue;
    const clean = (html, answer) => forDevice(typeIn(html, fields, answer)
      .replace(/\[sound:[^\]]*\]/g, "").replace(/<script\b[\s\S]*?<\/script\s*>/gi, ""));
    const sides = [clean(rendered.question, false), clean(rendered.answer, true)];
    const style = trimCss(nt.css, sides[0] + sides[1]);
    const styleName = "css-" + fnv32(enc.encode(style));
    if (!css.has(styleName)) {
      css.add(styleName);
      putJson(5, { [styleName]: style });
    }
    const idBytes = new Uint8Array(8);
    new DataView(idBytes.buffer).setBigUint64(0, BigInt(card.id), true);
    const entry = [idBytes];
    for (const side of sides) {
      const sized = await sizedImages(side, style, sizeOf);
      for (const name of imageNames(sized)) pictures.add(name);
      const data = enc.encode(`\x1eH${styleName}\x1f${sized}`);
      const size = new Uint8Array(4);
      new DataView(size.buffer).setUint32(0, data.length, true);
      entry.push(size, data);
    }
    const bytes = entry.reduce((n, p) => n + p.length, 0);
    if (chunkBytes + bytes > SIDE_CHUNK_BYTES) closeChunk();
    chunk.push(...entry);
    chunkCards++;
    chunkBytes += bytes;
  }
  noteStmt.free();
  closeChunk();
  if (own.length) putJson(7, own);

  let images = 0, imagesMissing = 0, seen = 0;
  for (const name of pictures) {
    if (onProgress) await onProgress(seen++, pictures.size, "pictures");
    const marked = /^(.*)#w(\d+)$/s.exec(name);
    const data = await mediaFor(apkg, marked ? marked[1] : name);
    const p = data && await decodePicture(data, name);
    if (!p) { imagesMissing++; continue; }
    const [tw, th] = fitPicture(p.w, p.h, marked ? Math.min(PICTURE_MAX[0], Number(marked[2])) : PICTURE_MAX[0]);
    const written = enc.encode(name);
    put(6, concatBytes([new Uint8Array([written.length & 255, written.length >> 8]), written,
                        pictureBits(p.rgba, p.w, p.h, tw, th)]));
    images++;
  }
  put(0, new Uint8Array(0));
  return { parts, cards: cards.length, studied: progress.length / 24, images, imagesMissing };
}

if (typeof module !== "undefined") {
  module.exports = { openApkg, loadCollection, listDecks, deckFile, fileStem, renderCard, forDevice, trimCss, sizedImages,
                     pictureBits, fitPicture, renderCloze, furigana, fieldIsEmpty, protoFields };
}
