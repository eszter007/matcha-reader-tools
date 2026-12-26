/* Manga converter core: pure logic ported line-for-line from matcha-reader's
 * tools/manga_convert/convert_manga.py (grid panel detection path).
 *
 * Given identical input pixels, panels.idx / panels.dat / meta.bin / toc.idx
 * produced here are byte-identical to the Python tool run with --no-ocr.
 * No DOM or canvas dependencies in this file — the browser pipeline lives in
 * manga-ui.js, and Node tests exercise these functions directly.
 */
"use strict";

const MANGA_FORMAT_VERSION = 3;   // v2: per-panel translation string. v3: per-block line boxes + flags, per-panel crop rect
const TOC_FORMAT_VERSION = 1;
const META_FORMAT_VERSION = 1;
/* Panel crops live in their own subfolder so the book folder holds only page images: the device
 * walks every entry of the book folder when opening a book, and a crop per panel dominated that
 * scan (measured 6499ms for 2396 entries, of which 219 were pages and 974 were crops). Matches
 * convert_manga.py:PANEL_CROP_SUBDIR. The device still reads the older flat layout. */
const PANEL_CROP_SUBDIR = "panels";

const MANGA_IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".avif", ".bmp"]);

const mangaEncoder = new TextEncoder();

function mangaFileExt(name) {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.substring(i).toLowerCase();
}

function isImageName(name) {
  return MANGA_IMAGE_EXTS.has(mangaFileExt(name));
}

function baseName(path) {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.substring(i + 1);
}

/* Pages in the order of a typed list of file names, one per line (convert_manga.py
 * --page-order-file). A line matches a page path, or the end of exactly one ("ch01/001.jpg",
 * "cover.jpg"). Unlisted pages are dropped. Returns {pages, unknown, dropped}. */
function orderPagesByList(pages, text) {
  const names = String(text).split(/\r?\n/).map((l) => l.trim().replace(/\\/g, "/")).filter(Boolean);
  const find = (key) => {
    const exact = pages.find((pg) => pg.name === key);
    if (exact) return exact;
    const ends = pages.filter((pg) => pg.name.endsWith("/" + key));
    return ends.length === 1 ? ends[0] : null;
  };
  const ordered = [];
  const used = new Set();
  const unknown = [];
  for (const key of names) {
    const pg = find(key);
    if (!pg) unknown.push(key);
    else if (!used.has(pg)) { ordered.push(pg); used.add(pg); }
  }
  return { pages: ordered, unknown, dropped: pages.length - used.size };
}

/* ── Page ordering (matches FsHelpers::sortFileList on the device) ── */

/* Natural sort key: list of [group, len, str] triples. Cover and copyright
 * pages are pinned to the front (see convert_manga.py:_natural_sort_key).
 *
 * The key is built from the WHOLE path, not just the basename. Archives that put each
 * chapter in its own folder restart page numbering inside it, so "ch01/001.jpg" and
 * "ch08/001.jpg" share a basename: keying or sorting on the basename alone collapses
 * them into one page and interleaves whatever survives. Including the directory sorts
 * ch01's pages before ch02's, which is the reading order those archives encode.
 * A flat archive has no directory component, so its order is unchanged -- which is why
 * this still matches convert_manga.py byte for byte on the reference fixtures.
 * The cover/copyright pin stays keyed on the basename, where those names live. */
function naturalSortKey(path) {
  const name = baseName(path);
  const lower = name.toLowerCase();
  if (lower.includes("cover")) return [[-2, 0, ""]];
  if (lower.includes("copyright")) return [[-1, 0, ""]];
  const full = String(path);
  const parts = [];
  let i = 0;
  while (i < full.length) {
    if (full[i] >= "0" && full[i] <= "9") {
      let j = i;
      while (j < full.length && full[j] >= "0" && full[j] <= "9") j++;
      const numStr = full.substring(i, j).replace(/^0+/, "");
      parts.push([0, numStr.length, numStr]);
      i = j;
    } else {
      parts.push([1, 0, full[i].toLowerCase()]);
      i += 1;
    }
  }
  return parts;
}

function compareNaturalKeys(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const [g1, l1, s1] = a[i];
    const [g2, l2, s2] = b[i];
    if (g1 !== g2) return g1 - g2;
    if (l1 !== l2) return l1 - l2;
    if (s1 !== s2) return s1 < s2 ? -1 : 1;
  }
  return a.length - b.length;
}

function naturalSortPaths(paths) {
  return paths
    .map((p) => ({ p, k: naturalSortKey(p) }))
    .sort((x, y) => compareNaturalKeys(x.k, y.k))
    .map((x) => x.p);
}

/* ── Panel detection: white-gutter grid heuristic ─────────────── */

/* PIL Image.convert("L") luminance (ITU-R 601-2), bit-exact. */
/* ── XTC / XTCH (Xteink native page format) ───────────────────
 *
 * Ported from the firmware's reader, not from a Python tool -- convert_manga.py has no XTC
 * export, so there is no reference output to diff against. Layout per lib/Xtc/Xtc/XtcTypes.h
 * and src/activities/reader/XtcReaderActivity.cpp:
 *
 *   file:  56-byte header, then a 16-byte page-table entry per page, then the page data
 *   page:  22-byte XTG/XTH header, then the bitmap
 *   XTG (1-bit):  row-major, 8 px/byte, MSB = leftmost, and 0 = BLACK (inverted vs the usual)
 *   XTH (2-bit):  two bit planes; columns right-to-left, 8 vertical px/byte, MSB = topmost;
 *                 value = (bit1 << 1) | bit2, 0=white 1=dark grey 2=light grey 3=black
 */
const XTC_MAGIC = 0x00435458;  // "XTC\0"
const XTG_MAGIC = 0x00475458;  // "XTG\0" -- 1-bit page
const XTH_MAGIC = 0x00485458;  // "XTH\0" -- 2-bit page
const XTC_HEADER_SIZE = 56;
const XTC_PAGE_ENTRY_SIZE = 16;
const XTG_PAGE_HEADER_SIZE = 22;

/* 1-bit page. `gray` is one byte per pixel; anything below `threshold` becomes black.
 * Dither first (floydSteinbergMono) for photographic art -- this is a hard threshold. */
function encodeXtgPage(gray, w, h, threshold = 128) {
  const rowBytes = (w + 7) >> 3;
  const out = new ByteWriter(XTG_PAGE_HEADER_SIZE + rowBytes * h);
  out.u32(XTG_MAGIC); out.u16(w); out.u16(h);
  out.u8(0); out.u8(0);                 // colorMode = monochrome, compression = none
  out.u32(rowBytes * h);
  out.u32(0); out.u32(0);               // md5 (optional) left zero
  const bmp = new Uint8Array(rowBytes * h).fill(0xff);  // 1 = white
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (gray[y * w + x] < threshold) bmp[y * rowBytes + (x >> 3)] &= ~(1 << (7 - (x & 7)));
    }
  }
  out.bytes(bmp);
  return out.toUint8Array();
}

/* 2-bit page. Height MUST be a multiple of 8: the firmware sizes the buffer as
 * ((w*h+7)/8)*2 but indexes it as ((h+7)/8)*w per plane, and those agree only then --
 * otherwise it reads past what it allocated. Callers pad the image instead. */
// Indexed by gray >> 6 (black, dark gray, light gray, white).
const XTH_VALUE_FOR_LEVEL = [3, 1, 2, 0];

function encodeXthPage(gray, w, h) {
  if (h % 8 !== 0) throw new Error(`XTH height must be a multiple of 8 (got ${h})`);
  const colBytes = h >> 3;
  const planeSize = (w * h + 7) >> 3;
  const out = new ByteWriter(XTG_PAGE_HEADER_SIZE + planeSize * 2);
  out.u32(XTH_MAGIC); out.u16(w); out.u16(h);
  out.u8(0); out.u8(0);
  out.u32(planeSize * 2);
  out.u32(0); out.u32(0);
  const plane1 = new Uint8Array(planeSize), plane2 = new Uint8Array(planeSize);
  for (let x = 0; x < w; x++) {
    const colIndex = w - 1 - x;
    for (let y = 0; y < h; y++) {
      // The reader's XTH values are not in tone order: 0=white, 1=dark gray, 2=light gray, 3=black.
      const v = XTH_VALUE_FOR_LEVEL[gray[y * w + x] >> 6];
      if (!v) continue;
      const off = colIndex * colBytes + (y >> 3);
      const bit = 7 - (y & 7);
      if (v & 2) plane1[off] |= 1 << bit;
      if (v & 1) plane2[off] |= 1 << bit;
    }
  }
  out.bytes(plane1); out.bytes(plane2);
  return out.toUint8Array();
}

/* Assemble the container.
 *
 * pages: [{bytes, w, h}] already encoded by encodeXtgPage/encodeXthPage, in reading order.
 * opts:  {isHq, title, author, language, toc:[{title, page}]}
 *
 * Layout matches both the firmware's reader and bigbag/epub-to-xtc-converter:
 *   header(56) | metadata(256) | chapters(96 each) | page index(16 each) | page data
 *
 * The container magic -- not the page magic -- is what tells the device the bit depth, so a
 * 2-bit book MUST say "XTCH" or its XTH pages get decoded as 1-bit. The reader also takes the
 * title from a fixed 0x38 and the author from 0xB8, which is the metadata block at offset 56,
 * and derives the chapter count from (pageTableOffset - chapterOffset) / 96 -- so the chapters
 * have to sit between the metadata and the index, not anywhere else. */
function buildXtcFile(pages, opts = {}) {
  const { isHq = false, title = "", author = "", language = "", toc = [] } = opts;
  const enc = new TextEncoder();
  const fit = (str, max) => enc.encode(str).subarray(0, max - 1);  // room for the NUL

  const HEADER = XTC_HEADER_SIZE, METADATA = 256, CHAPTER = 96;
  const chapterOffset = HEADER + METADATA;
  const indexOffset = chapterOffset + toc.length * CHAPTER;
  const dataOffset = indexOffset + pages.length * XTC_PAGE_ENTRY_SIZE;
  const total = dataOffset + pages.reduce((n, p) => n + p.bytes.length, 0);

  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  buf.set(enc.encode(isHq ? "XTCH" : "XTC\0"), 0);
  buf[4] = 1; buf[5] = 0;                       // version 1.0
  view.setUint16(6, pages.length, true);
  buf[8] = 0;                                   // readDirection (0 = L->R, as the reference writes)
  buf[9] = 1;                                   // hasMetadata
  buf[10] = 0;                                  // hasThumbnails
  buf[11] = toc.length ? 1 : 0;
  view.setUint32(12, 1, true);                  // currentPage, 1-based
  view.setBigUint64(0x10, BigInt(HEADER), true);        // metadataOffset
  view.setBigUint64(0x18, BigInt(indexOffset), true);   // pageTableOffset
  view.setBigUint64(0x20, BigInt(dataOffset), true);
  view.setBigUint64(0x28, 0n, true);                    // thumbOffset
  // Written as 64-bit: the header struct declares uint32 + padding here, but the reader seeks to
  // 0x30 and reads 8 bytes, so the two agree only if the padding is part of the value.
  view.setBigUint64(0x30, BigInt(toc.length ? chapterOffset : 0), true);

  buf.set(fit(title, 128), HEADER);
  buf.set(fit(author, 64), HEADER + 128);
  buf.set(fit(language, 16), HEADER + 224);
  // createTime deliberately left 0 rather than Date.now(): identical input should produce an
  // identical file, which a timestamp would break (and the reader never reads it).
  view.setUint16(HEADER + 244, 0, true);              // coverPage
  view.setUint16(HEADER + 246, toc.length, true);     // chapterCount

  toc.forEach((ch, i) => {
    const at = chapterOffset + i * CHAPTER;
    buf.set(fit(ch.title || `Chapter ${i + 1}`, 80), at);
    view.setUint16(at + 0x50, ch.page || 0, true);
    view.setUint16(at + 0x52, (toc[i + 1] ? toc[i + 1].page - 1 : pages.length - 1), true);
  });

  let off = dataOffset;
  pages.forEach((p, i) => {
    const at = indexOffset + i * XTC_PAGE_ENTRY_SIZE;
    view.setBigUint64(at, BigInt(off), true);
    view.setUint32(at + 8, p.bytes.length, true);
    view.setUint16(at + 12, p.w, true);
    view.setUint16(at + 14, p.h, true);
    buf.set(p.bytes, off);
    off += p.bytes.length;
  });
  return buf;
}

/* Fraction of a page's ink that falls inside the given panel rects (0..1).
 *
 * Panels-only books have no full page to fall back on, so anything the detector missed would be
 * unreachable. Measuring INK rather than area is what makes this useful: panels never tile a page
 * -- gutters, margins and the space around a splash are blank, so an area test would fail every
 * page. What matters is whether the drawn content is inside a panel.
 *
 * "Ink" is a pixel darker than `inkThreshold`, which assumes dark-on-light artwork (true for
 * manga); an inverted page reads as almost all ink and simply keeps its full page, which is the
 * safe direction to be wrong in. Returns 1 for a blank page (nothing to miss).
 *
 * rects are [x1, y1, x2, y2] in the same pixel space as gray/w/h. */
function panelInkCoverage(gray, w, h, rects, inkThreshold = 200) {
  const covered = new Uint8Array(w * h);
  for (const [x1, y1, x2, y2] of rects) {
    const rx1 = Math.max(0, Math.min(w, Math.round(x1)));
    const ry1 = Math.max(0, Math.min(h, Math.round(y1)));
    const rx2 = Math.max(0, Math.min(w, Math.round(x2)));
    const ry2 = Math.max(0, Math.min(h, Math.round(y2)));
    for (let y = ry1; y < ry2; y++) covered.fill(1, y * w + rx1, y * w + rx2);
  }
  let ink = 0, inkInside = 0;
  for (let i = 0; i < gray.length; i++) {
    if (gray[i] >= inkThreshold) continue;
    ink++;
    if (covered[i]) inkInside++;
  }
  return ink === 0 ? 1 : inkInside / ink;
}

function grayFromRGBA(rgba, w, h) {
  const gray = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = (rgba[p] * 19595 + rgba[p + 1] * 38470 + rgba[p + 2] * 7471 + 0x8000) >>> 16;
  }
  return gray;
}

/* Collapse boundary points that would create a too-small segment. */
function mergeSmallGaps(splits, minSize) {
  if (splits.length <= 2) return splits;
  const merged = [splits[0]];
  for (let i = 1; i < splits.length; i++) {
    const s = splits[i];
    if (s - merged[merged.length - 1] < minSize) continue;
    merged.push(s);
  }
  if (merged[merged.length - 1] !== splits[splits.length - 1]) {
    merged[merged.length - 1] = splits[splits.length - 1];
  }
  return merged;
}

/* Python's round(): halves go to the even neighbour (2.5 -> 2), where Math.round goes up. */
function pyRound(x) {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/* Detect panel rectangles by recursively cutting the page along its gutters.
 *
 * Each region is cut along the widest gutter that spans it from edge to edge, light (paper) or
 * dark (a black page), and each half is cut again on its own. A tall panel beside two stacked
 * ones is found that way: the vertical gutter isolates it before the stacked pair is split. Art
 * that crosses a gutter, insets and borderless pages have no clean full-span gutter and stay one
 * region. gray: Uint8Array of w*h luminance values. Returns [[x1,y1,x2,y2], ...].
 * Port of convert_manga.py:_detect_panels_grid. */
function detectPanelsGrid(gray, w, h) {
  const LIGHT = 215, DARK = 40, PURITY = 0.97;
  const minGutter = Math.max(6, Math.trunc(Math.min(w, h) * 0.013));
  const minPanelW = Math.max(40, Math.trunc(w * 0.06));
  const minPanelH = Math.max(40, Math.trunc(h * 0.05));

  // Every other pixel along the line, as the Python tool samples it.
  function isGutterCol(x, y1, y2) {
    let lights = 0, darks = 0, n = 0;
    for (let y = y1; y < y2; y += 2) {
      const v = gray[y * w + x];
      if (v > LIGHT) lights++;
      else if (v < DARK) darks++;
      n++;
    }
    return n > 0 && Math.max(lights, darks) / n >= PURITY;
  }
  function isGutterRow(y, x1, x2) {
    let lights = 0, darks = 0, n = 0;
    const row = y * w;
    for (let x = x1; x < x2; x += 2) {
      const v = gray[row + x];
      if (v > LIGHT) lights++;
      else if (v < DARK) darks++;
      n++;
    }
    return n > 0 && Math.max(lights, darks) / n >= PURITY;
  }

  // A run reaching the region's edge is margin, not a gutter.
  function interiorGutters(start, end, isGutter) {
    const gutters = [];
    let run = null;
    for (let pos = start; pos < end; pos++) {
      if (isGutter(pos)) {
        if (run === null) run = pos;
      } else if (run !== null) {
        if (pos - run >= minGutter && run > start) gutters.push([run, pos]);
        run = null;
      }
    }
    return gutters;
  }

  function widest(gutters) {
    let best = null;
    for (const g of gutters) if (!best || g[1] - g[0] > best[1] - best[0]) best = g;
    return best;
  }

  function splitRegion(box, depth) {
    const [x1, y1, x2, y2] = box;
    if (depth >= 12 || x2 - x1 < minPanelW * 2 || y2 - y1 < minPanelH * 2) return [box];
    const widestV = widest(interiorGutters(x1, x2, (x) => isGutterCol(x, y1, y2)));
    const widestH = widest(interiorGutters(y1, y2, (y) => isGutterRow(y, x1, x2)));
    const widthV = widestV ? widestV[1] - widestV[0] : 0;
    const widthH = widestH ? widestH[1] - widestH[0] : 0;
    if (widthV === 0 && widthH === 0) return [box];
    let children;
    if (widthV >= widthH) {
      const cut = Math.floor((widestV[0] + widestV[1]) / 2);
      children = [[x1, y1, cut, y2], [cut, y1, x2, y2]];
    } else {
      const cut = Math.floor((widestH[0] + widestH[1]) / 2);
      children = [[x1, y1, x2, cut], [x1, cut, x2, y2]];
    }
    const result = [];
    for (const child of children) {
      if (child[2] - child[0] >= minPanelW && child[3] - child[1] >= minPanelH) {
        result.push(...splitRegion(child, depth + 1));
      }
    }
    return result.length ? result : [box];
  }

  return splitRegion([0, 0, w, h], 0);
}

/* Map boxes from one image size to another: detection runs on the full-resolution page, pages
 * are stored smaller. Port of convert_manga.py:scale_panel_boxes. */
function scalePanelBoxes(boxes, sourceSize, targetSize) {
  const [sw, sh] = sourceSize, [tw, th] = targetSize;
  const kx = tw / sw, ky = th / sh;
  return boxes.map(([x1, y1, x2, y2]) => {
    const nx1 = Math.min(tw - 1, Math.max(0, pyRound(x1 * kx)));
    const ny1 = Math.min(th - 1, Math.max(0, pyRound(y1 * ky)));
    return [nx1, ny1, Math.min(tw, Math.max(nx1 + 1, pyRound(x2 * kx))), Math.min(th, Math.max(ny1 + 1, pyRound(y2 * ky)))];
  });
}

/* ── Ink measurements (convert_manga.py: INK_LEVEL and its users) ── */

/* A pixel darker than this is ink. */
const INK_LEVEL = 200;

/* Pillow's Image.resize(size, Image.BOX) for one 8-bit channel, to the bit: the same filter
 * windows, the same 22-bit fixed-point weights, and a rounded 8-bit image between the horizontal
 * and the vertical pass. The ink grid below is thresholded on these values, so an approximation
 * would move cells across the threshold. Port of Pillow's Resample.c (precompute_coeffs,
 * normalize_coeffs_8bpc, ImagingResample{Horizontal,Vertical}_8bpc). */
function pilBoxCoeffs(inSize, outSize) {
  const PRECISION = 1 << 22;
  const scale = inSize / outSize;
  const filterscale = scale < 1 ? 1 : scale;
  const support = 0.5 * filterscale;
  const ksize = Math.ceil(support) * 2 + 1;
  const bounds = new Int32Array(outSize * 2);
  const kk = new Int32Array(outSize * ksize);
  const weights = new Float64Array(ksize);
  const ss = 1 / filterscale;
  for (let xx = 0; xx < outSize; xx++) {
    const center = (xx + 0.5) * scale;
    let xmin = Math.trunc(center - support + 0.5);
    if (xmin < 0) xmin = 0;
    let xmax = Math.trunc(center + support + 0.5);
    if (xmax > inSize) xmax = inSize;
    xmax -= xmin;
    let ww = 0;
    for (let x = 0; x < xmax; x++) {
      const t = (x + xmin - center + 0.5) * ss;
      const wt = t > -0.5 && t <= 0.5 ? 1 : 0;
      weights[x] = wt;
      ww += wt;
    }
    for (let x = 0; x < xmax; x++) {
      const k = ww !== 0 ? weights[x] / ww : weights[x];
      kk[xx * ksize + x] = k < 0 ? Math.trunc(-0.5 + k * PRECISION) : Math.trunc(0.5 + k * PRECISION);
    }
    bounds[xx * 2] = xmin;
    bounds[xx * 2 + 1] = xmax;
  }
  return { ksize, bounds, kk };
}

function pilClip8(ss) {
  if (ss >= (1 << 22) * 256) return 255;
  if (ss <= 0) return 0;
  return ss >> 22;
}

function pilResizeHorizontal(src, w, h, outW) {
  const { ksize, bounds, kk } = pilBoxCoeffs(w, outW);
  const out = new Uint8Array(outW * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let xx = 0; xx < outW; xx++) {
      const xmin = bounds[xx * 2], xmax = bounds[xx * 2 + 1], k = xx * ksize;
      let ss = 1 << 21;
      for (let x = 0; x < xmax; x++) ss += src[row + xmin + x] * kk[k + x];
      out[y * outW + xx] = pilClip8(ss);
    }
  }
  return out;
}

function pilResizeVertical(src, w, h, outH) {
  const { ksize, bounds, kk } = pilBoxCoeffs(h, outH);
  const out = new Uint8Array(w * outH);
  for (let yy = 0; yy < outH; yy++) {
    const ymin = bounds[yy * 2], ymax = bounds[yy * 2 + 1], k = yy * ksize;
    for (let x = 0; x < w; x++) {
      let ss = 1 << 21;
      for (let y = 0; y < ymax; y++) ss += src[(ymin + y) * w + x] * kk[k + y];
      out[yy * w + x] = pilClip8(ss);
    }
  }
  return out;
}

/* The pass order is Pillow's too (ImagingResampleInner): vertical first only when the height
 * shrinks by more than twice what the width does. Pillow before 13.0 always went horizontal first
 * and rounds some cells differently, so the references must come from Pillow 13.0 or later. */
function pilResizeBox(src, w, h, outW, outH) {
  if (outW === w && outH === h) return src.slice();
  const horizontalFirst = !((h - outH) > (w - outW) * 2);
  if (horizontalFirst) {
    const mid = outW !== w ? pilResizeHorizontal(src, w, h, outW) : src;
    return outH !== h ? pilResizeVertical(mid, outW, h, outH) : mid;
  }
  const mid = outH !== h ? pilResizeVertical(src, w, h, outH) : src;
  return outW !== w ? pilResizeHorizontal(mid, w, outH, outW) : mid;
}

/* Art the confident panels leave uncovered is recovered as extra panels (fillUncoveredArt in
 * yolo.js). Ink is measured on a coarse grid of cells about GAP_CELL_FRAC of the page's short
 * side; a cell counts as ink when GAP_CELL_INK_FRAC of its pixels is darker than INK_LEVEL.
 * convert_manga.py:GAP_*. */
const GAP_CELL_FRAC = 0.016;
const GAP_CELL_INK_FRAC = 0.04;

/* Coarse ink map of the page: {grid (rows*cols, 1 = ink), rows, cols, cell (px)}.
 * Port of convert_manga.py:_ink_grid. */
function inkGrid(gray, w, h) {
  const cell = Math.max(4, pyRound(Math.min(w, h) * GAP_CELL_FRAC));
  const cols = Math.max(1, Math.floor(w / cell)), rows = Math.max(1, Math.floor(h / cell));
  // Fraction of dark pixels per cell: threshold first, then box-average down to the grid.
  const dark = new Uint8Array(w * h);
  for (let i = 0; i < dark.length; i++) dark[i] = gray[i] < INK_LEVEL ? 255 : 0;
  const small = pilResizeBox(dark, w, h, cols, rows);
  const level = 255 * GAP_CELL_INK_FRAC;
  const grid = new Uint8Array(rows * cols);
  for (let i = 0; i < grid.length; i++) grid[i] = small[i] >= level ? 1 : 0;
  return { grid, rows, cols, cell };
}

/* Number of ink pixels in a box, and its area. Outside the page counts as ink: Pillow pads a crop
 * that leaves the image with black. */
function inkCount(gray, w, h, box) {
  const [x1, y1, x2, y2] = box;
  const area = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const cx1 = Math.max(0, x1), cy1 = Math.max(0, y1), cx2 = Math.min(w, x2), cy2 = Math.min(h, y2);
  let inside = 0, ink = 0;
  for (let y = cy1; y < cy2; y++) {
    const row = y * w;
    for (let x = cx1; x < cx2; x++) {
      inside++;
      if (gray[row + x] < INK_LEVEL) ink++;
    }
  }
  return { ink: ink + (area - inside), area };
}

/* Fraction of a box that is ink. Port of convert_manga.py:_ink_frac. */
function inkFrac(gray, w, h, box) {
  const { ink, area } = inkCount(gray, w, h, box);
  return ink / Math.max(1, area);
}

/* The grid replaces a page-sized frame only when it finds a few real cells. A title line, a
 * credits list or a page of sketches cuts into dozens of strips, each a pointless zoom step, and a
 * nearly blank page (a disclaimer, a colophon) into empty cells. Every cell must cover this
 * fraction of the page, span this fraction of its width and height, and hold this much ink.
 * convert_manga.py:GRID_FALLBACK_*. */
const GRID_FALLBACK_MAX_CELLS = 8;
const GRID_FALLBACK_MIN_CELL_FRAC = 0.06;
const GRID_FALLBACK_MIN_SIDE_FRAC = 0.12;
const GRID_FALLBACK_MIN_INK_FRAC = 0.03;

/* Port of convert_manga.py:_grid_cell_is_panel. */
function gridCellIsPanel(gray, w, h, cell) {
  const cw = cell[2] - cell[0], ch = cell[3] - cell[1];
  if (cw * ch < GRID_FALLBACK_MIN_CELL_FRAC * w * h ||
      cw < GRID_FALLBACK_MIN_SIDE_FRAC * w || ch < GRID_FALLBACK_MIN_SIDE_FRAC * h) return false;
  return inkCount(gray, w, h, cell).ink >= GRID_FALLBACK_MIN_INK_FRAC * cw * ch;
}

/* Whether the grid's cells may replace a page-sized frame: a few of them, each a real panel. */
function gridFallbackAccepts(cells, gray, w, h) {
  return cells.length > 1 && cells.length <= GRID_FALLBACK_MAX_CELLS &&
    cells.every((c) => gridCellIsPanel(gray, w, h, c));
}

/* True when the panel covers almost the entire page in both dimensions. */
function isFullPagePanel(box, pageW, pageH, threshold = 0.95) {
  const w = Math.max(1, box[2] - box[0]);
  const h = Math.max(1, box[3] - box[1]);
  return w / Math.max(1, pageW) >= threshold && h / Math.max(1, pageH) >= threshold;
}

/* ── Device downscaling (--x3 / --x4) ─────────────────────────── */

/* Device screen sizes (portrait width × height), mirroring DEVICE_TARGETS in
 * convert_manga.py. Used to downscale pages/panels so the device never decodes
 * more pixels than its screen can show. */
/* Screen size per device the firmware supports, in portrait. One key per device so the page can
 * name it and restore the exact pick; several devices share a size. */
const MANGA_DEVICE_TARGETS = {
  x4: [480, 800],         // Xteink X4
  x4c: [480, 800],        // Xteink X4C
  x4pro: [480, 800],      // Xteink X4 Pro
  sticky: [480, 800],
  papermono: [480, 800],
  picco: [480, 800],      // BOOX Picco
  metalio: [480, 800],    // Metalio E-Ink 4 (3.97")
  onepage: [480, 800],    // OnePage Reader
  x3: [528, 792],         // Xteink X3
  eego: [552, 768],       // EEGO Reader A4
  m5paper: [540, 960],    // M5Paper v1.1
  lilygo: [540, 960],     // LilyGo T5 S3
  papers3: [540, 960],    // M5Stack PaperS3
  metalio4plus: [684, 1216],  // Metalio E-Ink 4 Plus
};

/* Compute the fitted size for an image of w×h against a device target (a
 * [tw, th] pair, or null to keep the original). Never upscales, never changes
 * aspect ratio. The firmware rotates a page/panel whose aspect doesn't match
 * the screen, so landscape images (w > h) are fitted against the swapped box.
 * Returns { w, h, resized }. Faithful port of convert_manga.py:fit_to_device's
 * dimension math (the actual pixel resample happens on a canvas in the UI). */
function fitToDeviceSize(w, h, target) {
  if (!Array.isArray(target) || target.length < 2) return { w, h, resized: false };
  let tw = target[0], th = target[1];
  if (w > h) { const t = tw; tw = th; th = t; }
  const scale = Math.min(tw / w, th / h);
  if (scale >= 1.0) return { w, h, resized: false };  // never upscale
  const nw = Math.min(tw, Math.max(1, Math.round(w * scale)));
  const nh = Math.min(th, Math.max(1, Math.round(h * scale)));
  return { w: nw, h: nh, resized: true };
}

/* ── Reading order: gutter cuts, with a "reads-before" graph as the fallback ── */

function yOverlapFrac(a, b) {
  const overlap = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  const minH = Math.min(a[3] - a[1], b[3] - b[1]);
  return Math.max(0, overlap) / Math.max(1, minH);
}

function xOverlapFrac(a, b) {
  const overlap = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const minW = Math.min(a[2] - a[0], b[2] - b[0]);
  return Math.max(0, overlap) / Math.max(1, minW);
}

function unionBox(a, b) {
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

/* A 4-koma strip is a column of equally sized panels with the same left and right edges. Edges
 * count as "the same" within YONKOMA_EDGE_TOL_FRAC of the page width. A column is a strip with
 * YONKOMA_MIN_STRIP_PANELS panels or more, and at least YONKOMA_MIN_STRIPS strips side by side are
 * needed before the page is read column by column. No strip is wider than
 * YONKOMA_MAX_STRIP_WIDTH_FRAC of the page, and its panels' heights differ by at most
 * YONKOMA_MAX_HEIGHT_RATIO. convert_manga.py:YONKOMA_*. */
const YONKOMA_EDGE_TOL_FRAC = 0.04;
const YONKOMA_MIN_STRIP_PANELS = 3;
const YONKOMA_MIN_STRIPS = 2;
const YONKOMA_MAX_STRIP_WIDTH_FRAC = 0.55;
const YONKOMA_MAX_HEIGHT_RATIO = 1.6;

/* The panels in 4-koma reading order if the page is laid out as side-by-side strips, else null.
 *
 * Strip collections are often bound into an ordinary volume as extras, so the layout is
 * recognized per page rather than set for the whole book. A page qualifies when at least two
 * columns are strips -- three or more stacked panels of similar height sharing their left and
 * right edges -- and nothing else on the page lines up into a column of its own. A single panel
 * down the side (a strip page's title panel) is allowed alongside them.
 *
 * A strip panel the detector cut in two (a sound effect or a figure breaking its art) lies within
 * a strip's edges without matching them; it is merged back into the strip panel it overlaps, or
 * with the other fragments of the same row. The strips are then read top to bottom, right to left
 * (left to right when rtl is false). Returns new boxes. Port of
 * convert_manga.py:yonkoma_reading_order. */
function yonkomaReadingOrder(panels, pageW, rtl = true) {
  if (panels.length < YONKOMA_MIN_STRIPS * YONKOMA_MIN_STRIP_PANELS) return null;
  const tol = pageW * YONKOMA_EDGE_TOL_FRAC;
  const columns = [];
  for (const p of panels) {
    const col = columns.find((c) => Math.abs(p[0] - c[0][0]) <= tol && Math.abs(p[2] - c[0][2]) <= tol);
    if (col) col.push(p.slice());
    else columns.push([p.slice()]);
  }

  const strips = [];
  const rest = [];
  for (const col of columns) {
    if (col.length < YONKOMA_MIN_STRIP_PANELS) {
      rest.push(...col);
      continue;
    }
    const width = Math.max(...col.map((p) => p[2])) - Math.min(...col.map((p) => p[0]));
    const heights = col.map((p) => p[3] - p[1]);
    const ordered = col.slice().sort((a, b) => a[1] - b[1]);
    let overlapping = false;
    for (let i = 0; i + 1 < ordered.length; i++) {
      if (yOverlapFrac(ordered[i], ordered[i + 1]) > 0.3) overlapping = true;
    }
    if (width > pageW * YONKOMA_MAX_STRIP_WIDTH_FRAC ||
        Math.max(...heights) > YONKOMA_MAX_HEIGHT_RATIO * Math.max(1, Math.min(...heights)) ||
        overlapping) return null;
    strips.push(ordered);
  }
  if (strips.length < YONKOMA_MIN_STRIPS) return null;

  const spans = strips.map((s) => [Math.min(...s.map((p) => p[0])), Math.max(...s.map((p) => p[2]))]);
  for (let i = 0; i < spans.length; i++) {  // strips never share horizontal space
    for (let j = i + 1; j < spans.length; j++) {
      const a = spans[i], b = spans[j];
      if (Math.min(a[1], b[1]) - Math.max(a[0], b[0]) > tol) return null;
    }
  }

  const lone = [];
  for (const p of rest) {
    const home = spans.findIndex(([x1, x2]) => p[0] >= x1 - tol && p[2] <= x2 + tol);
    if (home < 0) {
      // Straddles a strip: not a strip page.
      if (spans.some(([x1, x2]) => Math.min(p[2], x2) - Math.max(p[0], x1) > tol)) return null;
      lone.push(p);
      continue;
    }
    const strip = strips[home];
    let owner = strip[0];
    for (const s of strip) if (yOverlapFrac(s, p) > yOverlapFrac(owner, p)) owner = s;
    if (yOverlapFrac(owner, p) > 0.5) {
      const u = unionBox(owner, p);
      for (let k = 0; k < 4; k++) owner[k] = u[k];
    } else {
      strip.push(p);
      strip.sort((a, b) => a[1] - b[1]);
    }
  }
  for (const s of strips) {  // fragments of a row with no full panel: merge them with each other
    let i = 0;
    while (i < s.length - 1) {
      if (yOverlapFrac(s[i], s[i + 1]) > 0.5) s[i] = unionBox(s[i], s.splice(i + 1, 1)[0]);
      else i++;
    }
  }
  for (let i = 0; i < lone.length; i++) {  // two loose panels lined up: an ordinary page after all
    for (let j = i + 1; j < lone.length; j++) if (xOverlapFrac(lone[i], lone[j]) > 0.3) return null;
  }

  const units = strips.concat(lone.map((p) => [p]));
  const centre = (u) => (u[0][0] + u[0][2]) / 2;
  units.sort((a, b) => (rtl ? centre(b) - centre(a) : centre(a) - centre(b)));
  return units.flat();
}

/* Panels may overlap across a gutter and still be cut apart there: a slanted border pushes a
 * detected box past the gutter. The overlap allowed is GUTTER_CUT_TOL_FRAC of the group's extent,
 * or GUTTER_CUT_PANEL_FRAC of the smaller of the two panels meeting at the gutter, whichever is
 * larger. convert_manga.py:GUTTER_CUT_*. */
const GUTTER_CUT_TOL_FRAC = 0.03;
const GUTTER_CUT_PANEL_FRAC = 0.25;

/* Split panels at every gutter running the full extent of the group along `axis` (0 = vertical
 * gutters, splitting columns; 1 = horizontal gutters, splitting rows). Groups come back in
 * increasing coordinate order; a single group means no such gutter.
 * Port of convert_manga.py:_gutter_groups. */
function gutterGroups(panels, axis) {
  const lo = axis, hi = axis + 2;
  const ordered = panels.slice().sort((a, b) => a[lo] - b[lo] || a[hi] - b[hi]);
  const extent = Math.max(...panels.map((p) => p[hi])) - Math.min(...panels.map((p) => p[lo]));
  const tol = extent * GUTTER_CUT_TOL_FRAC;
  const groups = [[ordered[0]]];
  let reacher = ordered[0];  // the panel reaching furthest so far
  for (const p of ordered.slice(1)) {
    const smaller = Math.min(p[hi] - p[lo], reacher[hi] - reacher[lo]);
    if (p[lo] >= reacher[hi] - Math.max(tol, smaller * GUTTER_CUT_PANEL_FRAC)) groups.push([p]);
    else groups[groups.length - 1].push(p);
    if (p[hi] > reacher[hi]) reacher = p;
  }
  return groups;
}

/* Sort panels into reading order by cutting the page along its gutters. A gutter running the
 * whole width splits the page into rows, read top to bottom; a gutter running the whole height of
 * a row splits it into columns, read right to left (left to right when rtl is false); each piece
 * is cut again the same way. That handles layouts no comparison of two panels alone can order: a
 * tall panel between two stacked columns reads after the right column and before the left one.
 *
 * columnMajor = true is yonkoma (4-koma) order: columns first, each read top to bottom.
 *
 * A group with no full-length gutter -- slanted borders, overlapping boxes -- falls back to the
 * pairwise reads-before graph in sortPanelsGraph(). Port of
 * convert_manga.py:sort_panels_reading_order. */
function sortPanelsReadingOrder(panels, rtl = true, columnMajor = false) {
  if (panels.length <= 1) return panels.slice();
  for (const axis of columnMajor ? [0, 1] : [1, 0]) {
    const groups = gutterGroups(panels, axis);
    if (groups.length > 1) {
      if (axis === 0 && rtl) groups.reverse();
      return groups.flatMap((g) => sortPanelsReadingOrder(g, rtl, columnMajor));
    }
  }
  return sortPanelsGraph(panels, rtl, columnMajor);
}

/* Reading order from a "reads-before" graph and a topological sort. For every pair of panels:
 * if their vertical extents overlap substantially they are in the same tier and read
 * horizontally; if not, whichever is higher reads first. columnMajor swaps the axes (a tier is a
 * column). Same-rank ties are broken top to bottom, then along the reading direction; a cycle in
 * the pairwise rules reads the rest by position. Port of convert_manga.py:_sort_panels_graph. */
function sortPanelsGraph(panels, rtl = true, columnMajor = false) {
  const n = panels.length;
  if (n <= 1) return panels;

  const OVERLAP_THRESHOLD = 0.3;
  const edges = Array.from({ length: n }, () => []);
  const inDegree = new Array(n).fill(0);

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const a = panels[i], b = panels[j];
      const aCx = (a[0] + a[2]) / 2, bCx = (b[0] + b[2]) / 2;
      const aCy = (a[1] + a[3]) / 2, bCy = (b[1] + b[3]) / 2;
      let readsFirst;
      if (columnMajor) {
        readsFirst = xOverlapFrac(a, b) > OVERLAP_THRESHOLD
          ? aCy < bCy                          // same column: down it
          : (rtl ? aCx > bCx : aCx < bCx);     // different columns
      } else if (yOverlapFrac(a, b) > OVERLAP_THRESHOLD) {
        readsFirst = rtl ? aCx > bCx : aCx < bCx;  // same tier
      } else {
        readsFirst = aCy < bCy;                    // different tiers: top-to-bottom
      }
      if (readsFirst) {
        edges[i].push(j);
        inDegree[j]++;
      }
    }
  }

  function tieKey(i) {
    const [x1, y1, x2, y2] = panels[i];
    const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
    if (columnMajor) return [rtl ? -cx : cx, cy];
    return [cy, rtl ? -cx : cx];
  }
  const byTie = (a, b) => {
    const ka = tieKey(a), kb = tieKey(b);
    return ka[0] - kb[0] || ka[1] - kb[1];
  };

  let available = [];
  for (let i = 0; i < n; i++) if (inDegree[i] === 0) available.push(i);
  const result = [];
  while (available.length) {
    available.sort(byTie);
    const node = available.shift();
    result.push(node);
    for (const j of edges[node]) {
      inDegree[j]--;
      if (inDegree[j] === 0) available.push(j);
    }
  }

  if (result.length !== n) {
    const done = new Set(result);
    const rest = [];
    for (let i = 0; i < n; i++) if (!done.has(i)) rest.push(i);
    result.push(...rest.sort(byTie));
  }
  return result.map((i) => panels[i]);
}

/* The order a page's frames are read in: as 4-koma strips when the page is laid out that way and
 * detection is on, otherwise by gutter cuts. The two steps of convert_manga.py's main loop. */
function orderPanels(frames, pageW, rtl, columnMajor, yonkomaDetect = true) {
  const strips = yonkomaDetect ? yonkomaReadingOrder(frames, pageW, rtl) : null;
  return strips || sortPanelsReadingOrder(frames, rtl, columnMajor);
}

/* ── Two-page spreads (convert_manga.py:split_spread_image) ──── */

/* The crop rects of a landscape page's two halves, in reading order (the right half first when
 * rtl), or null for a portrait page, which stays whole. */
function spreadHalves(w, h, rtl = true) {
  if (w <= h) return null;
  const mid = Math.floor(w / 2);
  const left = [0, 0, mid, h], right = [mid, 0, w, h];
  return rtl ? [right, left] : [left, right];
}

/* Chapter entries moved onto the split pages: firstOutput[i] is the first output page of source
 * page i. Entries past the end are dropped. As convert_manga.py's main() remaps its TOC. */
function remapTocAfterSplit(entries, firstOutput) {
  return entries.filter(([i]) => i >= 0 && i < firstOutput.length).map(([i, title]) => [firstOutput[i], title]);
}

/* ── Language-aware OCR prompt ────────────────────────────────── */

/* Names for the language tags, used to tell the OCR model what it is looking at and
 * what to translate into. Only the primary subtag is looked up ("zh-Hant" -> "zh"), and
 * an unlisted tag just yields a prompt that doesn't name a language, which reads fine
 * and still works. Mirrors OCR_LANGUAGE_NAMES in convert_manga.py. */
const OCR_LANGUAGE_NAMES = {
  ja: "Japanese", en: "English", de: "German", fr: "French", es: "Spanish",
  it: "Italian", pt: "Portuguese", nl: "Dutch", sv: "Swedish", fi: "Finnish",
  da: "Danish", no: "Norwegian", pl: "Polish", cs: "Czech", hu: "Hungarian",
  ru: "Russian", uk: "Ukrainian", tr: "Turkish", ko: "Korean", zh: "Chinese",
  ar: "Arabic", he: "Hebrew", th: "Thai", vi: "Vietnamese", id: "Indonesian",
};

function ocrLanguageName(tag) {
  const primary = String(tag || "").trim().toLowerCase().replace(/_/g, "-").split("-")[0];
  return { primary, name: OCR_LANGUAGE_NAMES[primary] || "" };
}

/* The OCR prompt for a book in `language`, translated into `target`, read right-to-left
 * or not.
 *
 * Telling the model which language to expect matters: asked for "the Japanese text", it
 * will hallucinate Japanese out of a German speech bubble rather than transcribe what is
 * there. A book already in the target language gets no translation asked for at all --
 * the device shows translations as a reading aid, and "Oh no!" rendered into English is
 * noise. Reading order follows the panel order, not the language: it is a property of
 * the layout, and the same language appears in books of both conventions.
 *
 * Port of build_panel_ocr_prompt(), extended with a chosen target language (the Python
 * tool always translates into English). */
function buildPanelOcrPrompt(language = "", target = "en", rtl = true) {
  const src = ocrLanguageName(language);
  const dst = ocrLanguageName(target);
  const targetName = dst.name || "English";

  // "manga" only for Japanese (and for an unset language, where right-to-left panel
  // order is the strong hint). Chinese and Korean comics are manhua and manhwa; calling
  // them manga tells the model something false about the page for no gain.
  let pageDesc;
  if (src.primary === "ja") pageDesc = "a Japanese manga page";
  else if (!src.primary && rtl) pageDesc = "a manga page";
  else if (src.name) pageDesc = `a comic page in ${src.name}`;
  else pageDesc = "a comic page";

  const readingOrder = rtl ? "top-to-bottom, right-to-left" : "left-to-right, top-to-bottom";
  const textDesc = src.name ? `${src.name} text` : "text exactly as it appears";

  let translationInstruction, translationField;
  if (src.name && src.name === targetName) {
    // Nothing to translate -- say so explicitly, or the model invents a paraphrase.
    translationInstruction = `The text is already in ${targetName}, so no translation is needed.`;
    translationField = '""';
  } else {
    const targetPhrase = src.name ? `a ${src.name} comic` : "this comic";
    translationInstruction =
      `Then give\na single natural ${targetName} translation of all of it combined, in the same\n` +
      `reading order, as it would read in ${targetName === "English" ? "an" : "a"} ${targetName} localization of ${targetPhrase}.`;
    translationField =
      `"<natural ${targetName} translation of all the panel's text combined, in reading order>"`;
  }

  return `This image is a single panel cropped from ${pageDesc}.
List every piece of text/dialogue visible in this panel, in the order a
reader would read them (${readingOrder}). ${translationInstruction}

Also give every printed line inside each block separately -- for vertical text
each column is one line -- with its own tight box around just that line's
glyphs. Exclude furigana (small reading aids beside kanji) from text and boxes.

Return ONLY a JSON object, no other text:
{"blocks": [{"text": "<the ${textDesc}, its lines joined by \\n>",
             "bbox_2d": [ymin, xmin, ymax, xmax],
             "vertical": <true if the lines are vertical columns>,
             "lines": [{"text": "<one printed line>",
                        "bbox_2d": [ymin, xmin, ymax, xmax]}, ...]}, ...],
 "translation": ${translationField}}

bbox_2d is each text region's bounding box normalized to a 0-1000 scale
(0,0 = top-left of the panel image, 1000,1000 = bottom-right). If you
cannot determine a precise box, omit bbox_2d for that entry.
If there is no text in the panel, return {"blocks": [], "translation": ""}.`;
}

/* ── Printed-margin trim ──────────────────────────────────────── */

/* Bounding box of the artwork on a page, as [x1, y1, x2, y2], or null when the page
 * is blank or has no margin to remove. Printed comics carry a white border and a page
 * number that the device has no reason to render: it eats screen area, and it is the
 * difference between a page filling the display and floating in the middle of it.
 * Port of trim_page_margins(); the caller does the actual crop on a canvas. */
function trimMarginsBox(gray, w, h, threshold = 230, pad = 2) {
  let x1 = w, y1 = h, x2 = -1, y2 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (gray[row + x] < threshold) {
        if (x < x1) x1 = x;
        if (x > x2) x2 = x;
        if (y < y1) y1 = y;
        y2 = y;
      }
    }
  }
  if (x2 < 0) return null;  // page is entirely blank
  x1 = Math.max(0, x1 - pad);
  y1 = Math.max(0, y1 - pad);
  x2 = Math.min(w, x2 + 1 + pad);
  y2 = Math.min(h, y2 + 1 + pad);
  if (x1 === 0 && y1 === 0 && x2 === w && y2 === h) return null;  // nothing to trim
  return [x1, y1, x2, y2];
}

/* ── Webtoon / manhwa re-pagination ───────────────────────────── */
//
// A webtoon is one continuous vertical strip. Distributors ship it pre-sliced into
// fixed-height tiles, and those cuts land wherever the slicer's counter happened to
// reach -- straight through a face as often as not. Treating a tile as a page inherits
// every one of those cuts, so the strip is reassembled and re-cut at its own gutters.

const WEBTOON_BLANK_LEVEL = 244;  // a row this bright across its width is gutter, not art
const WEBTOON_MIN_GUTTER = 10;    // px; shorter blank runs are spacing inside a panel
const WEBTOON_MIN_PAGE_FRAC = 0.45;  // never cut earlier than this fraction of a full screen

/* Which rows of a grayscale buffer are blank across their full width. */
function blankRows(gray, w, h, sampleStep = 8) {
  const rows = new Array(h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let blank = true;
    for (let x = 0; x < w; x += sampleStep) {
      if (gray[row + x] <= WEBTOON_BLANK_LEVEL) { blank = false; break; }
    }
    rows[y] = blank;
  }
  return rows;
}

/* Cut offsets for a strip whose blank rows are `rows`, one screenful apart.
 *
 * Walks down the strip taking the LAST gutter that falls within a screen's reach, so a
 * page ends on a panel break wherever the art allows one. A stretch of art taller than
 * the screen has no gutter to find and is cut at the screen height -- unavoidable, and
 * better than shrinking the page until the whole run fits. Port of
 * _webtoon_cut_points(). */
function webtoonCutPoints(rows, pageH) {
  const height = rows.length;
  const cuts = [0];
  let y = 0;
  while (height - y > pageH) {
    const lo = y + Math.trunc(pageH * WEBTOON_MIN_PAGE_FRAC);
    const hi = y + pageH;
    let best = null;
    let runStart = null;
    for (let i = lo; i < hi; i++) {
      if (rows[i] && runStart === null) {
        runStart = i;
      } else if (!rows[i] && runStart !== null) {
        if (i - runStart >= WEBTOON_MIN_GUTTER) best = Math.floor((runStart + i) / 2);
        runStart = null;
      }
    }
    // A gutter still open at the window's end reaches past it: cut at the edge, which is
    // inside that gutter and so still a clean break.
    if (runStart !== null && hi - runStart >= WEBTOON_MIN_GUTTER) best = hi;
    y = best === null ? hi : best;
    cuts.push(y);
  }
  cuts.push(height);
  return cuts;
}

/* Panels of a re-cut webtoon page: the art blocks between its gutters.
 *
 * A webtoon is a single column, so a panel is a band of full-width rows with blank rows
 * above and below it. That is exactly what the format guarantees, and it needs no model
 * -- the manga panel detector looks for bordered rectangles in a grid and has nothing to
 * find here. Port of detect_webtoon_panels(). */
function detectWebtoonPanels(gray, w, h) {
  const rows = blankRows(gray, w, h);
  const blocks = [];
  let start = null;
  for (let y = 0; y < h; y++) {
    if (!rows[y] && start === null) start = y;
    else if (rows[y] && start !== null) { blocks.push([start, y]); start = null; }
  }
  if (start !== null) blocks.push([start, h]);

  // Blocks under a gutter's height are stray specks, not panels: fold them into the
  // block above so no artwork is left out of every panel.
  const merged = [];
  for (const [top, bottom] of blocks) {
    const prev = merged[merged.length - 1];
    if (prev && (top - prev[1] < WEBTOON_MIN_GUTTER || bottom - top < WEBTOON_MIN_GUTTER)) {
      prev[1] = bottom;
    } else {
      merged.push([top, bottom]);
    }
  }
  if (!merged.length) return [[0, 0, w, h]];
  return merged.map(([top, bottom]) => [0, top, w, bottom]);
}

/* ── 1-bit BMP output (Floyd-Steinberg dithering) ─────────────── */

/* Floyd-Steinberg error-diffusion dither of an 8-bit grayscale buffer down to
 * 1-bit black/white. Returns a Uint8Array of w*h values (1 = white, 0 = black).
 * Mirrors the intent of convert_manga.py's --mono path, which uses PIL's
 * Image.convert("L").convert("1") (Floyd-Steinberg is PIL's default dither):
 * threshold at 128, error diffused with the classic 7/3/5/1 kernel. Byte-exact
 * parity with PIL is not required — page and panel images are re-encoded in the
 * browser exactly like the JPEG path, and only the binary panels.idx/dat/
 * meta.bin/toc.idx files are compared byte-for-byte against the Python tool. */
/* Dither brightness presets, as gamma exponents applied before dithering.
 *
 * Dithering thresholds at 128, so a scan carrying a grey cast or heavy screentone has a
 * mass of pixels sitting just under it. They all turn black, error diffusion spreads that,
 * and the page comes out darker than the original (issue #9). A gamma curve is the right
 * correction: it moves the midtones where the problem is and leaves true black and true
 * white pinned, so line art keeps its blacks and paper stays paper.
 *
 * NORMAL is exactly 1, which skips the transform outright and leaves output byte-identical
 * to the Python tool. Browser-only: convert_manga.py always dithers at PIL's fixed 128.
 */
const DITHER_GAMMAS = { lightest: 0.55, lighter: 0.75, normal: 1, darker: 1.35 };

function validDitherGamma(v) {
  const g = typeof v === "number" ? v : DITHER_GAMMAS[v];
  return Number.isFinite(g) && g > 0 ? g : 1;
}

/* Apply a gamma curve to an 8-bit grayscale buffer. Returns the input untouched at gamma 1
 * so the default path allocates nothing and cannot drift from the Python output. */
function applyGrayGamma(gray, gamma) {
  const g = validDitherGamma(gamma);
  if (g === 1) return gray;
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    lut[v] = Math.max(0, Math.min(255, Math.round(255 * Math.pow(v / 255, g))));
  }
  const out = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) out[i] = lut[gray[i]];
  return out;
}

function floydSteinbergMono(gray, w, h) {
  // Signed accumulator so diffused error can push a pixel outside 0..255.
  const acc = new Int32Array(gray.length);
  for (let i = 0; i < gray.length; i++) acc[i] = gray[i];

  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      const oldVal = acc[i];
      const newVal = oldVal < 128 ? 0 : 255;
      out[i] = newVal ? 1 : 0;
      const err = oldVal - newVal;
      if (err === 0) continue;
      if (x + 1 < w) acc[i + 1] += (err * 7) >> 4;
      if (y + 1 < h) {
        if (x > 0) acc[i + w - 1] += (err * 3) >> 4;
        acc[i + w] += (err * 5) >> 4;
        if (x + 1 < w) acc[i + w + 1] += err >> 4;
      }
    }
  }
  return out;
}

/* Unsharp mask with a 3x3 Gaussian: shrinking a page to the screen softens line art and small
 * furigana, and this restores their edges. Differences up to `threshold` are left alone so JPEG
 * noise and flat screentone are not amplified; a stronger `amount` starts drawing halos. */
function unsharpMask(gray, w, h, amount = 0.6, threshold = 3) {
  const out = new Uint8Array(gray.length);
  for (let y = 0; y < h; y++) {
    const up = Math.max(0, y - 1) * w, row = y * w, down = Math.min(h - 1, y + 1) * w;
    for (let x = 0; x < w; x++) {
      const l = Math.max(0, x - 1), r = Math.min(w - 1, x + 1);
      const blur = (gray[up + l] + 2 * gray[up + x] + gray[up + r] +
                    2 * gray[row + l] + 4 * gray[row + x] + 2 * gray[row + r] +
                    gray[down + l] + 2 * gray[down + x] + gray[down + r]) / 16;
      const v = gray[row + x];
      const diff = v - blur;
      out[row + x] = Math.abs(diff) <= threshold ? v : Math.min(255, Math.max(0, Math.round(v + amount * diff)));
    }
  }
  return out;
}

/* Scans rarely have pure white paper or pure black ink (about 248 and 8 in a typical one).
 * Dithered as they are, the slightly gray paper becomes a sprinkle of dots across every speech
 * bubble. Stretching the range so near-white is white and near-black is black removes that and
 * keeps the midtones in between. */
function stretchPaperAndInk(gray, black = 16, white = 240) {
  const out = new Uint8Array(gray.length);
  const span = white - black;
  for (let i = 0; i < gray.length; i++) {
    const v = gray[i];
    out[i] = v <= black ? 0 : v >= white ? 255 : Math.round(((v - black) * 255) / span);
  }
  return out;
}

/* Floyd-Steinberg error diffusion to `levels` evenly spaced grays (0..255 values out). An XTH page
 * has four; rounding each pixel to the nearest one on its own flattens screentone and gradients
 * into blotches, while diffusing the error keeps their average tone. Pure white and pure black
 * stay exact and drop any error they receive: otherwise error leaking off ink edges travels
 * through blank paper and margins and surfaces there as stray dots. */
function floydSteinbergLevels(gray, w, h, levels) {
  const step = 255 / (levels - 1);
  const acc = new Int32Array(gray);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (gray[i] === 255 || gray[i] === 0) {
        out[i] = gray[i];
        continue;
      }
      const oldVal = acc[i];
      const q = Math.min(levels - 1, Math.max(0, Math.round(oldVal / step)));
      const newVal = Math.round(q * step);
      out[i] = newVal;
      const err = oldVal - newVal;
      if (err === 0) continue;
      if (x + 1 < w) acc[i + 1] += (err * 7) >> 4;
      if (y + 1 < h) {
        if (x > 0) acc[i + w - 1] += (err * 3) >> 4;
        acc[i + w] += (err * 5) >> 4;
        if (x + 1 < w) acc[i + w + 1] += err >> 4;
      }
    }
  }
  return out;
}

/* Dither styles other than Floyd-Steinberg, for the outputs that are dithered in the browser
 * (1-bit BMP, XTC, XTCH). Atkinson diffuses only 6/8 of the error, so flat areas stay cleaner and
 * line art crisper, at the cost of shadow detail; ordered dithering (8x8 Bayer) gives a regular
 * pattern with no worms, which suits screentone. */
const DITHER_STYLES = ["floyd", "atkinson", "ordered"];

function validDitherStyle(v) { return DITHER_STYLES.includes(v) ? v : "floyd"; }

const BAYER8 = (() => {
  const m = [[0]];
  let n = 1;
  while (n < 8) {
    const next = [];
    for (let y = 0; y < n * 2; y++) next.push(new Array(n * 2));
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const v = m[y][x] * 4;
        next[y][x] = v; next[y][x + n] = v + 2; next[y + n][x] = v + 3; next[y + n][x + n] = v + 1;
      }
    }
    m.length = 0; m.push(...next); n *= 2;
  }
  return m.map((row) => row.map((v) => (v + 0.5) / 64));  // thresholds in (0, 1)
})();

/* Atkinson or ordered dither of 8-bit gray to `levels` evenly spaced grays (0..255 out). Like
 * floydSteinbergLevels, pure white and pure black stay exact. */
function ditherLevelsStyled(gray, w, h, levels, style) {
  const step = 255 / (levels - 1);
  const out = new Uint8Array(w * h);
  if (style === "ordered") {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x, v = gray[i];
        if (v === 255 || v === 0) { out[i] = v; continue; }
        const scaled = v / step;
        const base = Math.floor(scaled);
        const q = Math.min(levels - 1, base + (scaled - base > BAYER8[y & 7][x & 7] ? 1 : 0));
        out[i] = Math.round(q * step);
      }
    }
    return out;
  }
  const acc = new Int32Array(gray);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (gray[i] === 255 || gray[i] === 0) { out[i] = gray[i]; continue; }
      const q = Math.min(levels - 1, Math.max(0, Math.round(acc[i] / step)));
      out[i] = Math.round(q * step);
      const e = (acc[i] - out[i]) >> 3;  // Atkinson: 1/8 to six neighbours
      if (e === 0) continue;
      if (x + 1 < w) acc[i + 1] += e;
      if (x + 2 < w) acc[i + 2] += e;
      if (y + 1 < h) {
        if (x > 0) acc[i + w - 1] += e;
        acc[i + w] += e;
        if (x + 1 < w) acc[i + w + 1] += e;
      }
      if (y + 2 < h) acc[i + 2 * w] += e;
    }
  }
  return out;
}

/* 1-bit dither (1 = white) in the chosen style; Floyd-Steinberg is the Python tool's. */
function ditherMono(gray, w, h, style = "floyd") {
  if (validDitherStyle(style) === "floyd") return floydSteinbergMono(gray, w, h);
  const levels = ditherLevelsStyled(gray, w, h, 2, style);
  for (let i = 0; i < levels.length; i++) levels[i] = levels[i] ? 1 : 0;
  return levels;
}

/* Dither to `levels` grays in the chosen style. */
function ditherLevels(gray, w, h, levels, style = "floyd") {
  return validDitherStyle(style) === "floyd" ? floydSteinbergLevels(gray, w, h, levels)
    : ditherLevelsStyled(gray, w, h, levels, style);
}

/* Title, series and volume guessed from a file name, for books whose file carries no metadata:
 * "Spy x Family v01.cbz" -> series "Spy x Family", volume 1, title "Spy x Family 1". Release
 * tags in brackets ("(Digital)", "[Group]") are dropped. Any field it cannot tell is left empty. */
function metaFromFileName(name) {
  let base = String(name || "").replace(/\.[^./]+$/, "").replace(/_/g, " ");
  base = base.replace(/\s*[\[(（【][^\])）】]*[\])）】]/g, " ").replace(/\s+/g, " ").trim();
  const patterns = [
    /^(.*?)[\s.,-]*(?:v|vol\.?|volume|tome|t\.)\s*0*(\d+(?:\.\d+)?)\b/i,
    /^(.*?)\s*第?\s*0*(\d+)\s*[巻卷권]/,
    /^(.*?)[\s.,-]+#?0*(\d{1,3}(?:\.\d+)?)$/,
  ];
  for (const re of patterns) {
    const m = base.match(re);
    if (m && m[1].trim()) {
      const series = m[1].replace(/[\s.,-]+$/, "").trim();
      const index = parseFloat(m[2]);
      return { title: `${series} ${m[2].replace(/^0+(?=\d)/, "")}`, series, seriesIndex: index };
    }
  }
  return { title: base, series: "", seriesIndex: null };
}

/* Where to cut a book of `total` pages into parts of about `size` pages, for readers that run out
 * of memory on one big XTC/XTCH. Each cut lands on a chapter start when one lies within 40% of
 * the target, so parts open at a chapter; otherwise it falls at the target. Returns the start
 * index of every part (always beginning with 0). */
function partStarts(total, size, chapterStarts = []) {
  const starts = [0];
  if (!(size > 0) || total <= size) return starts;
  const chapters = [...new Set(chapterStarts)].filter((p) => p > 0 && p < total).sort((a, b) => a - b);
  let start = 0;
  while (total - start > size * 1.4) {
    const target = start + size;
    const near = chapters.filter((p) => p >= start + size * 0.6 && p <= start + size * 1.4);
    const cut = near.length ? near.reduce((a, b) => (Math.abs(b - target) < Math.abs(a - target) ? b : a)) : target;
    starts.push(cut);
    start = cut;
  }
  return starts;
}

/* ── Image clean-up (browser only) ───────────────────────────────── */

/* Midtone darkening presets, as gamma exponents (above 1 darkens). Black and white stay put, so
 * paper stays paper and line art keeps its blacks; pale screentone gains weight on e-ink. */
const CONTRAST_GAMMAS = { off: 1, light: 1.15, medium: 1.3, strong: 1.5 };

/* One tone curve per colour channel for a page: auto-levels (each channel's darkest and lightest
 * 0.5% become black and white, which also whitens yellowed paper) and/or midtone darkening.
 * Built from the whole page and reused for its panel crops, so a crop matches its page. Returns
 * null when it would change nothing. Without enough ink for a black point, only the paper is
 * brought to white. */
function toneCurve(rgba, { levels = false, contrast = "off" } = {}) {
  const gamma = CONTRAST_GAMMAS[contrast] || 1;
  const bounds = [[0, 255], [0, 255], [0, 255]];
  if (levels) {
    const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
    let n = 0;
    for (let i = 0; i < rgba.length; i += 16) {  // every 4th pixel is plenty for a histogram
      hist[0][rgba[i]]++; hist[1][rgba[i + 1]]++; hist[2][rgba[i + 2]]++;
      n++;
    }
    const cut = n * 0.005;
    for (let c = 0; c < 3; c++) {
      let lo = 0, hi = 255, acc = 0;
      for (; lo < 255 && (acc += hist[c][lo]) < cut; lo++);
      acc = 0;
      for (; hi > 0 && (acc += hist[c][hi]) < cut; hi--);
      // Too little ink to find a black point (a blank or text-only page): still whiten the paper.
      if (hi - lo >= 64) bounds[c] = [lo, hi];
      else if (hi >= 128) bounds[c] = [0, hi];
    }
  }
  const identity = bounds.every(([lo, hi]) => lo === 0 && hi === 255) && gamma === 1;
  if (identity) return null;
  return bounds.map(([lo, hi]) => {
    const lut = new Uint8Array(256);
    for (let v = 0; v < 256; v++) {
      const t = Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
      lut[v] = Math.round(255 * Math.pow(t, gamma));
    }
    return lut;
  });
}

/* Apply per-channel tone curves to RGBA pixels, in place. */
function applyToneCurve(rgba, luts) {
  const [r, g, b] = luts;
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = r[rgba[i]]; rgba[i + 1] = g[rgba[i + 1]]; rgba[i + 2] = b[rgba[i + 2]];
  }
}

/* unsharpMask() for RGBA, per colour channel, in place. */
function sharpenRGBA(rgba, w, h, amount = 0.6, threshold = 3) {
  const src = new Uint8ClampedArray(rgba);
  for (let y = 0; y < h; y++) {
    const up = Math.max(0, y - 1) * w, row = y * w, down = Math.min(h - 1, y + 1) * w;
    for (let x = 0; x < w; x++) {
      const l = Math.max(0, x - 1), r = Math.min(w - 1, x + 1);
      for (let c = 0; c < 3; c++) {
        const at = (p) => src[p * 4 + c];
        const blur = (at(up + l) + 2 * at(up + x) + at(up + r) + 2 * at(row + l) + 4 * at(row + x) +
          2 * at(row + r) + at(down + l) + 2 * at(down + x) + at(down + r)) / 16;
        const v = at(row + x), diff = v - blur;
        if (Math.abs(diff) > threshold) rgba[(row + x) * 4 + c] = Math.round(v + amount * diff);
      }
    }
  }
}

/* Pack a 1-bit mono buffer (1 = white) into a standard uncompressed BI_RGB BMP:
 * 14-byte file header, 40-byte BITMAPINFOHEADER, a 2-entry black/white palette,
 * then bottom-up rows padded to a 4-byte stride with MSB-first bit packing.
 * This is exactly the shape the device's 1-bit fast path expects (see
 * lib/GfxRenderer/Bitmap.cpp in matcha-reader). */
function encodeBmp1bit(mono, w, h) {
  const rowBytes = ((w + 31) >> 5) << 2;   // 4-byte-aligned row stride
  const pixelBytes = rowBytes * h;
  const HEADER = 14 + 40 + 8;              // file header + DIB header + palette
  const out = new ByteWriter(HEADER + pixelBytes);

  // BMP file header (14 bytes).
  out.u8(0x42); out.u8(0x4d);              // "BM"
  out.u32(HEADER + pixelBytes);            // file size
  out.u32(0);                              // reserved
  out.u32(HEADER);                         // offset to pixel data

  // BITMAPINFOHEADER (40 bytes).
  out.u32(40);                             // header size
  out.u32(w);                              // width  (positive)
  out.u32(h);                              // height (positive → bottom-up)
  out.u16(1);                              // planes
  out.u16(1);                              // bits per pixel
  out.u32(0);                              // BI_RGB (uncompressed)
  out.u32(pixelBytes);                     // image byte size
  out.u32(0); out.u32(0);                  // x/y pixels-per-metre
  out.u32(2);                              // colours used
  out.u32(0);                              // important colours

  // Palette: index 0 = black, index 1 = white (stored B, G, R, reserved).
  out.u8(0); out.u8(0); out.u8(0); out.u8(0);
  out.u8(0xff); out.u8(0xff); out.u8(0xff); out.u8(0);

  // Pixel rows: bottom-up, MSB-first bits, zero-padded to rowBytes.
  const rowBuf = new Uint8Array(rowBytes);
  for (let y = h - 1; y >= 0; y--) {
    rowBuf.fill(0);
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (mono[row + x]) rowBuf[x >> 3] |= 0x80 >> (x & 7);
    }
    out.bytes(rowBuf);
  }
  return out.toUint8Array();
}

/* Convenience: RGBA pixels → 1-bit Floyd-Steinberg-dithered BMP bytes. */
function encodeMonoBmpFromRGBA(rgba, w, h, gamma = 1, style = "floyd") {
  const gray = applyGrayGamma(grayFromRGBA(rgba, w, h), gamma);
  return encodeBmp1bit(ditherMono(gray, w, h, style), w, h);
}

/* ── Binary output ────────────────────────────────────────────── */

/* Page-pixel line boxes for one OCR block, or none when they cannot be trusted
 * (convert_manga.py:block_lines_from_ocr). Returns {text, lines, vertical}: `text` is the
 * block text rebuilt from its lines -- so line i is exactly the i-th "\n" segment, which is
 * how the device finds a line's characters -- or null to keep the block's own text. Lines
 * are kept only when every one has a box and a non-empty text: a partial set would shift
 * every later line onto the wrong segment, which is worse than none (the device then looks
 * the whole block up). */
function blockLinesFromOcr(block, originX, originY, panelW, panelH) {
  const none = { text: null, lines: [], vertical: false };
  const raw = block.lines;
  if (!Array.isArray(raw) || raw.length === 0) return none;
  const lines = [];
  const texts = [];
  for (const line of raw) {
    if (line === null || typeof line !== "object" || Array.isArray(line)) return none;
    const text = String(line.text ?? "").trim();
    const box = line.bbox_2d;
    if (!text || text.includes("\n") || !(Array.isArray(box) && box.length === 4)) return none;
    const v = box.map((n) => (typeof n === "number" || typeof n === "string") && String(n).trim() !== "" ? Number(n) : NaN);
    if (v.some((n) => !Number.isFinite(n))) return none;
    const [ymin, xmin, ymax, xmax] = v;
    if (ymax <= ymin || xmax <= xmin) return none;
    lines.push([
      originX + Math.trunc((xmin / 1000) * panelW), originY + Math.trunc((ymin / 1000) * panelH),
      originX + Math.trunc((xmax / 1000) * panelW), originY + Math.trunc((ymax / 1000) * panelH),
    ]);
    texts.push(text);
  }
  // Trust the model's flag when it gave one; otherwise the shape of the lines decides.
  let vertical = block.vertical;
  if (typeof vertical !== "boolean") {
    const tall = lines.filter(([x1, y1, x2, y2]) => y2 - y1 > x2 - x1).length;
    vertical = tall * 2 >= lines.length;
  }
  return { text: texts.join("\n"), lines: lines.slice(0, 255), vertical };
}

const LINE_FLAG_VERTICAL = 0x01;

/* panelsWithText: [{box:[x1,y1,x2,y2], crop:[x1,y1,x2,y2],
 * textBlocks:[{box:[x1,y1,x2,y2], text, lines:[[x1,y1,x2,y2]...], vertical}], translation}]
 * — encodes one page's data (convert_manga.py:encode_page), byte for byte. `crop` is the page
 * region the panel's crop image shows (panel plus margin); it defaults to the panel box. */
function encodePage(panelsWithText) {
  const buf = new ByteWriter(256);
  const panelCount = Math.min(panelsWithText.length, 255);
  buf.u8(panelCount);
  buf.u8(0);

  for (const panel of panelsWithText.slice(0, panelCount)) {
    const [x1, y1, x2, y2] = panel.box;
    const w = x2 - x1, h = y2 - y1;
    const textBlocks = panel.textBlocks || [];
    const textCount = Math.min(textBlocks.length, 255);

    let translationBytes = mangaEncoder.encode(panel.translation || "");
    if (translationBytes.length > 0xffff) translationBytes = translationBytes.subarray(0, 0xffff);

    buf.u16(Math.max(0, x1));
    buf.u16(Math.max(0, y1));
    buf.u16(Math.max(0, w));
    buf.u16(Math.max(0, h));
    buf.u8(textCount);
    buf.u8(0);
    buf.u16(translationBytes.length);
    buf.bytes(translationBytes);
    // v3: the page region the panel's crop image shows, so a point on a zoomed panel maps back.
    const [cx1, cy1, cx2, cy2] = panel.crop || panel.box;
    buf.u16(Math.max(0, cx1));
    buf.u16(Math.max(0, cy1));
    buf.u16(Math.max(0, cx2 - cx1));
    buf.u16(Math.max(0, cy2 - cy1));

    for (const tb of textBlocks.slice(0, textCount)) {
      // Blocks carry corners (x1, y1, x2, y2); the format stores x, y, w, h. Before v3 the
      // corners were written straight into the w/h fields -- harmless while nothing on the
      // device read block boxes, but v3's line hit test does, so write the size.
      const [tx, ty, tx2, ty2] = tb.box;
      let textBytes = mangaEncoder.encode(tb.text);
      if (textBytes.length > 0xffff) textBytes = textBytes.subarray(0, 0xffff);
      buf.u16(Math.max(0, tx));
      buf.u16(Math.max(0, ty));
      buf.u16(Math.max(0, tx2 - tx));
      buf.u16(Math.max(0, ty2 - ty));
      buf.u16(textBytes.length);
      buf.bytes(textBytes);
      const lines = (tb.lines || []).slice(0, 255);
      buf.u8(lines.length);
      buf.u8(tb.vertical ? LINE_FLAG_VERTICAL : 0);
      for (const [lx1, ly1, lx2, ly2] of lines) {
        buf.u16(Math.max(0, lx1));
        buf.u16(Math.max(0, ly1));
        buf.u16(Math.max(0, lx2 - lx1));
        buf.u16(Math.max(0, ly2 - ly1));
      }
    }
  }

  return buf.toUint8Array();
}

/* idxRecords: [{offset, length, w, h}]. Returns panels.idx bytes. */
function writePanelsIdx(idxRecords) {
  const out = new ByteWriter(8 + idxRecords.length * 12);
  out.u32(MANGA_FORMAT_VERSION);
  out.u32(idxRecords.length);
  for (const r of idxRecords) {
    out.u32(r.offset);
    out.u32(r.length);
    out.u16(r.w);
    out.u16(r.h);
  }
  return out.toUint8Array();
}

/* Country codes commonly typed in place of the language code. Left uncorrected,
 * each would open a second reading-stats bucket for a language that already has
 * one. Mirror of convert_manga.py:LANGUAGE_ALIASES. */
const LANGUAGE_ALIASES = { jp: "ja", cn: "zh", kr: "ko" };

/* Lowercase the language subtag and correct those aliases. Region/script subtags
 * keep their case ("zh-Hant" stays intact): the device reduces to the primary
 * subtag on its own, so there is no reason to discard the detail on disk.
 * Mirror of convert_manga.py:normalize_language. */
function normalizeLanguage(language) {
  const tag = String(language || "").trim();
  if (!tag) return "";
  let sep = tag.indexOf("-");
  if (sep < 0) sep = tag.indexOf("_");
  const primary = (sep >= 0 ? tag.slice(0, sep) : tag).toLowerCase();
  const rest = sep >= 0 ? tag.slice(sep + 1) : "";
  const corrected = LANGUAGE_ALIASES[primary] || primary;
  return rest ? corrected + "-" + rest : corrected;
}

/* language is written as an OPTIONAL TRAILER after the author bytes, and the
 * format version deliberately stays 1: firmware predating the field reads
 * exactly the header, title and author and never looks further, so it ignores
 * the extra bytes instead of rejecting the file. Newer firmware detects the
 * trailer by checking whether any bytes remain. Any future field must follow
 * the same rule -- append only, never reorder or resize what comes before. */
/* series/seriesIndex go in an optional trailer after the language one (see convert_manga.py):
 * u16 seriesLen + UTF-8 name + float32 volume (NaN when unknown). */
function writeMetaBin(title, author, language, series = "", seriesIndex = null) {
  const lang = normalizeLanguage(language);
  if (!title && !author && !lang && !series) return null;
  let titleBytes = mangaEncoder.encode(title || "");
  let authorBytes = mangaEncoder.encode(author || "");
  let languageBytes = mangaEncoder.encode(lang);
  if (titleBytes.length > 0xffff) titleBytes = titleBytes.subarray(0, 0xffff);
  if (authorBytes.length > 0xffff) authorBytes = authorBytes.subarray(0, 0xffff);
  if (languageBytes.length > 0xffff) languageBytes = languageBytes.subarray(0, 0xffff);
  let seriesBytes = mangaEncoder.encode(series || "");
  // Whole characters only, as convert_manga.py trims.
  if (seriesBytes.length > 255) {
    seriesBytes = mangaEncoder.encode(new TextDecoder().decode(seriesBytes.subarray(0, 255)).replace(/\uFFFD$/, ""));
  }
  const trailerLen = languageBytes.length || seriesBytes.length ? 2 + languageBytes.length : 0;
  const seriesLen = seriesBytes.length ? 2 + seriesBytes.length + 4 : 0;
  const out = new ByteWriter(8 + titleBytes.length + authorBytes.length + trailerLen + seriesLen);
  out.u32(META_FORMAT_VERSION);
  out.u16(titleBytes.length);
  out.u16(authorBytes.length);
  out.bytes(titleBytes);
  out.bytes(authorBytes);
  if (languageBytes.length || seriesBytes.length) {
    out.u16(languageBytes.length);
    out.bytes(languageBytes);
  }
  if (seriesBytes.length) {
    out.u16(seriesBytes.length);
    out.bytes(seriesBytes);
    const index = new Uint8Array(4);
    const inRange = Number.isFinite(seriesIndex) && Math.abs(seriesIndex) < 3.0e38;  // float32
    new DataView(index.buffer).setFloat32(0, inRange ? seriesIndex : NaN, true);
    out.bytes(index);
  }
  return out.toUint8Array();
}

/* entries: [[pageIndex, title], ...]. Returns toc.idx bytes. */
function writeTocIdx(entries, addCover = true) {
  // Defensive: pageIndex is written as u32, so anything negative would wrap into a huge
  // page number instead of failing. Callers already filter, but this is the last point
  // before the bytes are committed.
  entries = entries.filter(([pageIndex]) => Number.isInteger(pageIndex) && pageIndex >= 0);
  entries = entries.slice().sort((a, b) => a[0] - b[0]);
  if (addCover && (entries.length === 0 || entries[0][0] !== 0)) {
    entries = [[0, "Cover"], ...entries];
  }
  const out = new ByteWriter(64);
  out.u32(TOC_FORMAT_VERSION);
  out.u32(entries.length);
  for (const [pageIndex, title] of entries) {
    let titleBytes = mangaEncoder.encode(title);
    if (titleBytes.length > 0xffff) titleBytes = titleBytes.subarray(0, 0xffff);
    out.u32(pageIndex);
    out.u16(titleBytes.length);
    out.bytes(titleBytes);
  }
  return out.toUint8Array();
}

/* ── EPUB helpers (regex-based, mirroring the Python tool) ────── */

function pathDirname(p) {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.substring(0, i);
}

function pathNorm(p) {
  const parts = p.split("/");
  const out = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length && out[out.length - 1] !== "..") out.pop();
      else out.push("..");
    } else {
      out.push(part);
    }
  }
  return out.join("/") || ".";
}

function pathJoinNorm(dir, rel) {
  return pathNorm(dir ? dir + "/" + rel : rel);
}

/* Parse the OPF path out of META-INF/container.xml. */
function epubOpfPath(containerXml) {
  const m = containerXml.match(/full-path="([^"]+)"/);
  return m ? m[1] : null;
}

/* Returns {manifest: Map(id→href), spineIds: [id, ...]}. */
function epubParseOpf(opf) {
  const manifest = new Map();
  for (const m of opf.matchAll(/<item[^>]*id="([^"]+)"[^>]*href="([^"]+)"/g)) {
    manifest.set(m[1], m[2]);
  }
  for (const m of opf.matchAll(/<item[^>]*href="([^"]+)"[^>]*id="([^"]+)"/g)) {
    manifest.set(m[2], m[1]);
  }
  const spineIds = [...opf.matchAll(/<itemref[^>]*idref="([^"]+)"/g)].map((m) => m[1]);
  return { manifest, spineIds };
}

/* Decode the five predefined XML entities plus numeric character references.
 *
 * Metadata and chapter titles are pulled out of XML with regexes rather than a parser, so
 * whatever the file escaped arrives still escaped: a ComicInfo <Title>Tom &amp; Jerry</Title>
 * would otherwise reach meta.bin -- and the output folder name -- as the literal "Tom &amp;
 * Jerry". Deliberately NOT html.unescape's full HTML5 named-entity set: convert_manga.py
 * decodes exactly this set, and the two tools have to agree byte for byte. A single pass is
 * what makes "&amp;lt;" come back as "&lt;" rather than "<".
 * Mirror of convert_manga.py:xml_unescape. */
const XML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

function xmlUnescape(text) {
  return String(text).replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);/g, (match, ent) => {
    if (ent[0] === "#") {
      const cp = ent[1] === "x" || ent[1] === "X"
        ? parseInt(ent.substring(2), 16)
        : parseInt(ent.substring(1), 10);
      if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return match;
      try { return String.fromCodePoint(cp); } catch (e) { return match; }
    }
    return Object.prototype.hasOwnProperty.call(XML_ENTITIES, ent) ? XML_ENTITIES[ent] : match;
  });
}

function epubMetadataFromOpf(opf) {
  let title = "", author = "", language = "";
  const t = opf.match(/<dc:title[^>]*>([^<]+)<\/dc:title>/);
  if (t) title = xmlUnescape(t[1]).trim();
  const a = opf.match(/<dc:creator[^>]*>([^<]+)<\/dc:creator>/);
  if (a) author = xmlUnescape(a[1]).trim();
  const l = opf.match(/<dc:language[^>]*>([^<]+)<\/dc:language>/);
  if (l) language = xmlUnescape(l[1]).trim();
  // Calibre's series meta, else EPUB 3's belongs-to-collection.
  let series = "", seriesIndex = null;
  // Attributes in any order: <meta name="calibre:series" content="..."/> or content first.
  const calibreMeta = (name) => {
    for (const tag of opf.match(/<meta\b[^>]*>/g) || []) {
      if (tag.includes(`name="${name}"`)) return tag.match(/\bcontent="([^"]*)"/);
    }
    return null;
  };
  let s = calibreMeta("calibre:series");
  let i = calibreMeta("calibre:series_index");
  if (!s) {
    s = opf.match(/<meta[^>]*property="belongs-to-collection"[^>]*>([^<]+)<\/meta>/);
    i = opf.match(/<meta[^>]*property="group-position"[^>]*>([^<]+)<\/meta>/);
  }
  if (s) {
    series = xmlUnescape(s[1]).trim();
    seriesIndex = i && Number.isFinite(parseFloat(i[1])) ? parseFloat(i[1]) : null;
  }
  return { title, author, language, series, seriesIndex };
}

function cbzMetadataFromComicInfo(xml) {
  let title = "", author = "", language = "";
  const t = xml.match(/<Title>([^<]+)<\/Title>/);
  if (t) title = xmlUnescape(t[1]).trim();
  const a = xml.match(/<Writer>([^<]+)<\/Writer>/);
  if (a) author = xmlUnescape(a[1]).trim();
  const l = xml.match(/<LanguageISO>([^<]+)<\/LanguageISO>/);
  if (l) language = xmlUnescape(l[1]).trim();
  let series = "", seriesIndex = null;
  const s = xml.match(/<Series>([^<]+)<\/Series>/);
  if (s) {
    series = xmlUnescape(s[1]).trim();
    const n = xml.match(/<Number>([^<]+)<\/Number>/);
    seriesIndex = n && Number.isFinite(parseFloat(n[1])) ? parseFloat(n[1]) : null;
  }
  return { title, author, language, series, seriesIndex };
}

/* Chapter starts a ComicInfo.xml marks with <Page Image="N" Bookmark="Title"/>, as
 * [[pageIndex, title]] sorted by page. Image is the page's position in the archive's reading
 * order, which is the order the pages are collected in. */
function comicInfoBookmarks(xml, pageCount) {
  const entries = [];
  for (const m of xml.matchAll(/<Page\b([^>]*?)\/?>/g)) {
    const image = m[1].match(/\bImage="(\d+)"/);
    const bookmark = m[1].match(/\bBookmark="([^"]*)"/);
    if (!image || !bookmark) continue;
    const page = Number(image[1]);
    const title = xmlUnescape(bookmark[1]).trim();
    if (title && page < pageCount) entries.push([page, title]);
  }
  return entries.sort((a, b) => a[0] - b[0]);
}

/* Chapters from an archive's folder layout, as [[pageIndex, folderName]]: each folder below the
 * folders every page shares (a book's own wrapper) starts a chapter at its first page. A cover or
 * copyright page that naturalSortKey pins to the front does not start one. Returns [] unless the
 * pages are split over at least two folders. `orderedPaths` is the final page order. */
function chaptersFromFolders(orderedPaths) {
  const dirs = orderedPaths.map((p) => pathNorm(p).split("/").slice(0, -1));
  let shared = 0;
  while (dirs.length && dirs.every((d) => d.length > shared && d[shared] === dirs[0][shared])) shared++;
  const entries = [];
  const seen = new Set();
  dirs.forEach((d, i) => {
    if (d.length <= shared) return;
    const folder = d[shared];
    if (seen.has(folder) || /cover|copyright/i.test(baseName(orderedPaths[i]))) return;
    seen.add(folder);
    entries.push([i, folder.trim()]);
  });
  return entries.length >= 2 ? entries : [];
}

/* Extract [(href, title)] entries from an EPUB3 nav document's toc nav. */
function epubTocFromNav(navXhtml, navPath) {
  const navDir = pathDirname(navPath);
  const entries = [];
  const tocM = navXhtml.match(/<nav[^>]*epub:type="toc"[^>]*>([\s\S]*?)<\/nav>/);
  if (!tocM) return entries;
  for (const aM of tocM[1].matchAll(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const href = pathJoinNorm(navDir, aM[1]);
    const title = xmlUnescape(aM[2].replace(/<[^>]+>/g, "")).trim();
    if (title) entries.push([href, title]);
  }
  return entries;
}

/* Extract [(href, title)] entries from an EPUB2 toc.ncx document. */
function epubTocFromNcx(ncx, ncxPath) {
  const ncxDir = pathDirname(ncxPath);
  const entries = [];
  for (const npM of ncx.matchAll(/<navPoint\b[\s\S]*?<\/navPoint>/g)) {
    const block = npM[0];
    const textM = block.match(/<text>([\s\S]*?)<\/text>/);
    const srcM = block.match(/<content[^>]*src="([^"]+)"/);
    if (textM && srcM) {
      const href = pathJoinNorm(ncxDir, srcM[1]);
      const title = xmlUnescape(textM[1]).trim();
      if (title) entries.push([href, title]);
    }
  }
  return entries;
}

/* Find the EPUB3 nav document href in an OPF, or null. */
function epubNavHref(opf) {
  let m = opf.match(/<item[^>]*properties="[^"]*\bnav\b[^"]*"[^>]*href="([^"]+)"/);
  if (m) return m[1];
  m = opf.match(/<item[^>]*href="([^"]+)"[^>]*properties="[^"]*\bnav\b[^"]*"/);
  return m ? m[1] : null;
}

/* Find the EPUB2 NCX href in an OPF, or null. */
function epubNcxHref(opf) {
  const ncxM = opf.match(/<spine[^>]*toc="([^"]+)"/);
  if (!ncxM) return null;
  const ncxId = ncxM[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let hrefM = opf.match(new RegExp(`<item[^>]*id="${ncxId}"[^>]*href="([^"]+)"`));
  if (!hrefM) hrefM = opf.match(new RegExp(`<item[^>]*href="([^"]+)"[^>]*id="${ncxId}"`));
  return hrefM ? hrefM[1] : null;
}

/* Parse the chapters textarea: one per line, "<page_index><TAB or |><title>". */
function parseTocText(text) {
  const entries = [];
  const warnings = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (!line.trim()) continue;
    const sep = line.includes("\t") ? "\t" : "|";
    const idx = line.indexOf(sep);
    if (idx < 0) {
      warnings.push(`Chapter line ${i + 1} not in "<page> ${sep === "\t" ? "TAB" : "|"} <title>" format, skipping`);
      continue;
    }
    const pageIndex = parseInt(line.substring(0, idx).trim(), 10);
    if (!Number.isInteger(pageIndex)) {
      warnings.push(`Chapter line ${i + 1} has a non-integer page index, skipping`);
      continue;
    }
    // Page indices are 0-based, and toc.idx stores them as u32. A negative one would wrap
    // (-5 becomes 4294967291) and point the device at a page that cannot exist -- the Python
    // tool's struct.pack refuses it outright, so drop the line and say why rather than
    // writing a chapter nobody can navigate to.
    if (pageIndex < 0) {
      warnings.push(`Chapter line ${i + 1} has a negative page index, skipping`);
      continue;
    }
    entries.push([pageIndex, line.substring(idx + 1).trim()]);
  }
  return { entries, warnings };
}

/* ── Mokuro input ────────────────────────────────────────────────────────────
 * Mokuro (https://github.com/kha-white/mokuro) writes <volume>.mokuro beside the <volume>/ folder
 * of page images. Pages are listed in reading order, each with its text blocks in the source
 * image's pixels: a block box, a vertical flag, and one quad and one string per printed line.
 * Matches convert_manga.py's load_mokuro / mokuro_text_blocks / assign_blocks_to_panels. */

/* Folder names a volume's images may sit in: the .mokuro file's stem, and for "<volume>.mo.mokuro"
 * (as some mokuro setups name it) also "<volume>". As convert_mokuro_library.py:image_dirs. */
function mokuroImageDirs(stem) {
  return /\.mo$/i.test(stem) ? [stem, stem.slice(0, -3)] : [stem];
}

/* Whether an archive member is a volume's .mokuro file, not macOS litter beside one. */
function isMokuroMember(name) {
  const parts = String(name).replace(/\\/g, "/").split("/");
  return /\.mokuro$/i.test(name) && !parts.includes("__MACOSX") && !parts[parts.length - 1].startsWith("._");
}

function parseMokuroVolume(jsonText, fileName) {
  const data = JSON.parse(jsonText);
  const pages = Array.isArray(data.pages) ? data.pages : [];
  if (!pages.length) throw new Error(`${fileName} lists no pages`);
  const stem = baseName(fileName).replace(/\.mokuro$/i, "");
  const folders = mokuroImageDirs(stem);
  return {
    title: String(data.title || ""),
    volume: String(data.volume || folders[folders.length - 1]),
    // The image folder is named after the .mokuro file (folders: every name it may have).
    folder: stem,
    folders,
    pages: pages.map((p) => ({
      imgPath: String(p.img_path || ""),
      width: Number(p.img_width) || 0,
      height: Number(p.img_height) || 0,
      blocks: Array.isArray(p.blocks) ? p.blocks : [],
    })).filter((p) => p.imgPath),
  };
}

/* Series name, title ("series volume") and volume number; Mokuro only reads Japanese. */
function mokuroMeta(volume) {
  const series = volume.title;
  const title = series ? `${series} ${volume.volume}`.trim() : volume.volume;
  const m = /\d+(?:\.\d+)?/.exec(volume.volume);
  return { title, author: "", language: "ja", series, seriesIndex: m && series ? parseFloat(m[0]) : null };
}

/* Mokuro blocks as text blocks in output page space. toPage(x, y) maps a source-image point to
 * the written page. A block keeps its line boxes only when every line has a quad and some text. */
function mokuroTextBlocks(blocks, toPage) {
  const out = [];
  for (const block of blocks) {
    const texts = (Array.isArray(block.lines) ? block.lines : []).map((t) => String(t).replace(/\n/g, "").trim());
    if (!texts.some(Boolean)) continue;
    const box = block.box;
    if (!Array.isArray(box) || box.length !== 4) continue;
    const [x1, y1] = toPage(box[0], box[1]);
    const [x2, y2] = toPage(box[2], box[3]);
    let lines = [];
    const quads = Array.isArray(block.lines_coords) ? block.lines_coords : [];
    if (quads.length === texts.length && texts.every(Boolean)) {
      for (const quad of quads) {
        const xs = quad.map((pt) => pt[0]), ys = quad.map((pt) => pt[1]);
        const [lx1, ly1] = toPage(Math.min(...xs), Math.min(...ys));
        const [lx2, ly2] = toPage(Math.max(...xs), Math.max(...ys));
        if (lx2 <= lx1 || ly2 <= ly1) { lines = []; break; }
        lines.push([lx1, ly1, lx2, ly2]);
      }
    }
    const text = lines.length ? texts.join("\n") : texts.join("");
    const tb = { box: [x1, y1, x2, y2], text, lines: lines.slice(0, 255), vertical: !!block.vertical };
    // Built-in recognition's per-line confidence, for the text check; never written to the book.
    const conf = block.lines_conf;
    if (lines.length && Array.isArray(conf) && conf.length === texts.length) tb.conf = conf.slice(0, 255);
    out.push(tb);
  }
  return out;
}

/* Text blocks found on a w x h page, mapped onto the same page at tw x th. */
function scaleTextBlocks(blocks, w, h, tw, th) {
  const sx = tw / w, sy = th / h;
  const map = ([x1, y1, x2, y2]) => [Math.round(x1 * sx), Math.round(y1 * sy), Math.round(x2 * sx), Math.round(y2 * sy)];
  return blocks.map((b) => ({ ...b, box: map(b.box), lines: b.lines.map(map), ...(b.conf ? { conf: b.conf.slice() } : {}) }));
}

/* A bubble added by hand: a box drawn on the page and its text, one printed line per text line. The
 * box is shared out evenly among the lines -- columns right to left when vertical, rows top to
 * bottom otherwise -- so each line has a box for word lookup. Empty lines are dropped; the block
 * keeps `added` so its box can still be moved and its text edited as a whole. */
function textBlockFromBox(box, text, vertical) {
  const texts = String(text).split(/\r?\n/).map((t) => t.trim()).filter(Boolean).slice(0, 255);
  const [x1, y1, x2, y2] = box.map(Math.round);
  const n = Math.max(1, texts.length);
  const lines = texts.map((_, k) => (vertical
    ? [Math.round(x2 - ((k + 1) * (x2 - x1)) / n), y1, Math.round(x2 - (k * (x2 - x1)) / n), y2]
    : [x1, Math.round(y1 + (k * (y2 - y1)) / n), x2, Math.round(y1 + ((k + 1) * (y2 - y1)) / n)]));
  return { box: [x1, y1, x2, y2], text: texts.join("\n"), lines, vertical: !!vertical, conf: texts.map(() => 1), added: true };
}

/* A block's lines as [{text, box, conf}]: one per line box, or the whole text as one line when the
 * block has no line boxes. */
function textBlockLines(block) {
  if (!block.lines.length) return [{ text: block.text, box: block.box, conf: 1 }];
  const texts = block.text.split("\n");
  return block.lines.map((box, i) => ({ text: texts[i] ?? "", box, conf: block.conf ? block.conf[i] ?? 1 : 1 }));
}

/* The block rebuilt from edited lines; empty lines are dropped, and with them the block (null). A
 * block that had no line boxes stays one line. */
function textBlockFromLines(block, lines) {
  const kept = lines.map((l) => ({ ...l, text: String(l.text).replace(/\s*\n\s*/g, "").trim() })).filter((l) => l.text);
  if (!kept.length) return null;
  if (!block.lines.length) return { ...block, text: kept.map((l) => l.text).join("") };
  const b = { ...block, text: kept.map((l) => l.text).join("\n"), lines: kept.map((l) => l.box.slice()) };
  if (block.conf) b.conf = kept.map((l) => l.conf);
  else delete b.conf;
  return b;
}

/* Each block goes to the panel holding its centre, else the one it overlaps most, else the
 * nearest. Blocks keep their Mokuro order within a panel. */
function assignBlocksToPanels(blocks, panels) {
  const owned = panels.map(() => []);
  if (!panels.length) return owned;
  const overlap = (a, b) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
    Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  for (const b of blocks) {
    const [bx1, by1, bx2, by2] = b.box;
    const cx = (bx1 + bx2) / 2, cy = (by1 + by2) / 2;
    let best = panels.findIndex(([x1, y1, x2, y2]) => x1 <= cx && cx < x2 && y1 <= cy && cy < y2);
    if (best < 0) {
      const overlaps = panels.map((p) => overlap(b.box, p));
      const most = Math.max(...overlaps);
      if (most > 0) {
        best = overlaps.indexOf(most);
      } else {
        const dist = (p) => ((p[0] + p[2]) / 2 - cx) ** 2 + ((p[1] + p[3]) / 2 - cy) ** 2;
        best = panels.reduce((bi, p, i) => (dist(p) < dist(panels[bi]) ? i : bi), 0);
      }
    }
    owned[best].push(b);
  }
  return owned;
}

if (typeof module !== "undefined") {
  module.exports = {
    MANGA_FORMAT_VERSION, isImageName, baseName, mangaFileExt,
    naturalSortKey, compareNaturalKeys, naturalSortPaths,
    grayFromRGBA, mergeSmallGaps, detectPanelsGrid, isFullPagePanel, panelInkCoverage, pyRound,
    scalePanelBoxes, INK_LEVEL, pilResizeBox, GAP_CELL_FRAC, GAP_CELL_INK_FRAC, inkGrid, inkCount, inkFrac,
    GRID_FALLBACK_MAX_CELLS, GRID_FALLBACK_MIN_CELL_FRAC, GRID_FALLBACK_MIN_SIDE_FRAC, GRID_FALLBACK_MIN_INK_FRAC,
    gridCellIsPanel, gridFallbackAccepts,
    floydSteinbergMono, floydSteinbergLevels, ditherMono, ditherLevels, DITHER_STYLES, validDitherStyle, stretchPaperAndInk, unsharpMask, encodeBmp1bit, encodeMonoBmpFromRGBA,
    DITHER_GAMMAS, validDitherGamma, applyGrayGamma, metaFromFileName, partStarts,
    CONTRAST_GAMMAS, toneCurve, applyToneCurve, sharpenRGBA,
    MANGA_DEVICE_TARGETS, fitToDeviceSize, orderPagesByList,
    yOverlapFrac, xOverlapFrac, unionBox, sortPanelsReadingOrder, sortPanelsGraph, gutterGroups,
    GUTTER_CUT_TOL_FRAC, GUTTER_CUT_PANEL_FRAC, yonkomaReadingOrder, orderPanels,
    YONKOMA_EDGE_TOL_FRAC, YONKOMA_MIN_STRIP_PANELS, YONKOMA_MIN_STRIPS, YONKOMA_MAX_STRIP_WIDTH_FRAC,
    YONKOMA_MAX_HEIGHT_RATIO, spreadHalves, remapTocAfterSplit,
    OCR_LANGUAGE_NAMES, ocrLanguageName, buildPanelOcrPrompt,
    trimMarginsBox,
    WEBTOON_BLANK_LEVEL, WEBTOON_MIN_GUTTER, WEBTOON_MIN_PAGE_FRAC,
    blankRows, webtoonCutPoints, detectWebtoonPanels,
    encodePage, blockLinesFromOcr, writePanelsIdx, writeMetaBin, writeTocIdx, normalizeLanguage, PANEL_CROP_SUBDIR,
    encodeXtgPage, encodeXthPage, buildXtcFile,
    pathDirname, pathNorm, pathJoinNorm,
    epubOpfPath, epubParseOpf, epubMetadataFromOpf, cbzMetadataFromComicInfo, comicInfoBookmarks, chaptersFromFolders,
    xmlUnescape,
    epubTocFromNav, epubTocFromNcx, epubNavHref, epubNcxHref, parseTocText,
    parseMokuroVolume, mokuroImageDirs, isMokuroMember, mokuroMeta, mokuroTextBlocks, assignBlocksToPanels, scaleTextBlocks, textBlockLines, textBlockFromLines, textBlockFromBox,
  };
}
