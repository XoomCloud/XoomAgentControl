// Heuristic extraction of tilt-panel marks and dimensions from PDF text.
// Works on drawings that contain real text (CAD-exported PDFs). Scanned
// drawings have no text layer - use the AI reader or the measure tool instead.
//
// Input: pages = [{ page: 1, items: [{ str, x, y }] }]
// Output: { panels: [{ mark, qty, width, height, thickness, openings, page, source }], lines }

// Panel marks: P1, P-01, PNL 12, PANEL 3A, TP4, WP-07, EP2, IP-3
const MARK_RE = /\b(P|PNL|PANEL|TP|WP|EP|IP|TU|WALL)\s*[-_.]?\s*(\d{1,3}[A-Z]?)\b/gi;
// "6000 x 3200", "6,000 X 3,200", "6.000 × 3.200" (metres), "6000W x 3200H"
const MARK_TEST = new RegExp(MARK_RE.source, "i");
const PAIR_RE = /(\d{1,2}[,\s]?\d{3}(?:\.\d+)?|\d{1,2}\.\d{1,3}|\d{3,5})\s*(?:mm|m|W)?\s*[xX×*]\s*(\d{1,2}[,\s]?\d{3}(?:\.\d+)?|\d{1,2}\.\d{1,3}|\d{3,5})\s*(?:mm|m|H)?/g;
const NUM_RE = /(?<![\w.])(\d{1,2},\d{3}|\d+(?:\.\d+)?)(?![\w.])/g;
const QTY_RE = /(?:\bqty\.?\s*[:=]?\s*(\d{1,3})\b|\b(\d{1,3})\s*(?:off|no\.?|nos|pcs|panels?)\b|\(\s*x\s*(\d{1,3})\s*\))/i;
const OPENING_RE = /\b(?:opening|door|window|pen(?:etration)?|rsd|roller\s*door|pa\s*door|op)\b[^0-9]{0,12}(\d{3,5})\s*[xX×*]\s*(\d{3,5})/gi;

/** Group positioned text items into reading-order lines. */
export function groupLines(items, tolerance = 3) {
  const sorted = [...items].filter((i) => i.str && i.str.trim()).sort((a, b) => b.y - a.y || a.x - b.x);
  const lines = [];
  for (const it of sorted) {
    let line = lines.find((l) => Math.abs(l.y - it.y) <= tolerance);
    if (!line) {
      line = { y: it.y, items: [] };
      lines.push(line);
    }
    line.items.push(it);
  }
  return lines
    .map((l) => {
      l.items.sort((a, b) => a.x - b.x);
      return { y: l.y, text: l.items.map((i) => i.str.trim()).join(" ").replace(/\s+/g, " ") };
    })
    .sort((a, b) => b.y - a.y);
}

function toMm(raw) {
  const s = String(raw).replace(/[,\s]/g, "");
  const n = Number(s);
  if (!Number.isFinite(n)) return NaN;
  // Values like 6.4 / 12.25 are metres; whole numbers >= 100 are mm.
  if (n > 0 && n < 50 && /\./.test(s)) return Math.round(n * 1000);
  return n;
}

function normaliseMark(prefix, num) {
  const p = prefix.toUpperCase();
  const base = p === "PANEL" || p === "PNL" ? "P" : p;
  const digits = num.toUpperCase().replace(/^0+(?=\d)/, "");
  return `${base}${digits}`;
}

const plausibleSide = (mm) => mm >= 300 && mm <= 30000;

/** Pull width/height/thickness out of the text that follows a mark. */
export function dimsFromText(text) {
  // Opening callouts ("RSD 4000x4500", "PA DOOR 920x2100") are not panel sizes.
  text = text.replace(OPENING_RE, " ");
  PAIR_RE.lastIndex = 0;
  const pair = PAIR_RE.exec(text);
  if (pair) {
    const a = toMm(pair[1]);
    const b = toMm(pair[2]);
    if (plausibleSide(a) && plausibleSide(b)) {
      const rest = text.slice(0, pair.index) + " " + text.slice(pair.index + pair[0].length);
      return { width: a, height: b, thickness: thicknessFrom(rest) };
    }
  }
  // Schedule rows: "P1  6000  8400  200 ..." -> first two plausible numbers.
  const nums = [...text.matchAll(NUM_RE)].map((m) => toMm(m[1]));
  const sides = nums.filter(plausibleSide);
  if (sides.length >= 2) {
    return { width: sides[0], height: sides[1], thickness: thicknessFrom(text, sides.slice(0, 2)) };
  }
  return null;
}

function thicknessFrom(text, exclude = []) {
  const t = [...text.matchAll(NUM_RE)]
    .map((m) => toMm(m[1]))
    .find((n) => n >= 100 && n <= 400 && !exclude.includes(n));
  return t || null;
}

function openingsFromText(text) {
  const out = [];
  OPENING_RE.lastIndex = 0;
  let m;
  while ((m = OPENING_RE.exec(text))) {
    out.push({ w: Number(m[1]), h: Number(m[2]), count: 1 });
  }
  return out;
}

// Shop-drawing title block (Tekla Structures and similar), one panel per sheet:
//   TILT UP-P17 / THICKNESS [mm] 150 / LENGTH [mm] 3947 / HEIGHT [mm] 4830 / AREA [m²] 18.84
const TB_NUM = "([0-9][0-9,]*(?:\\.[0-9]+)?)";
const TB_FIELD = (label, unit) => new RegExp(`\\b${label}\\s*(?:\\[\\s*${unit}\\s*\\]|\\(\\s*${unit}\\s*\\))?\\s*[:=]?\\s*${TB_NUM}`, "i");
const TB = {
  thickness: TB_FIELD("THICKNESS", "mm"),
  length: TB_FIELD("(?:LENGTH|WIDTH)", "mm"),
  height: TB_FIELD("HEIGHT", "mm"),
  area: TB_FIELD("AREA", "m(?:²|2|\\^2)"),
  weight: TB_FIELD("WEIGHT", "t"),
};
const TB_MARK_RE = /\b(?:TILT[\s-]*UP|PANEL(?:\s*(?:MARK|NO\.?|ID))?)\s*[-–:]?\s*([A-Z]{0,4}[-_]?\d{1,4}[A-Z]?)\b/i;
const DWG_NO_RE = /\bDrawing\s*No\.?\s*:?\s*([A-Z]{1,4}[-_]?\d{1,4}[A-Z]?)\b/i;

const tbNumber = (re, text) => {
  const m = text.match(re);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
};

/**
 * Read a single-panel title block from a sheet's lines. Returns null unless the
 * sheet has a mark plus length and height in labelled fields.
 */
export function extractTitleBlock(lines) {
  // Each line on its own so a label only ever reads the value beside it.
  const texts = lines.map((l) => (typeof l === "string" ? l : l.text));
  const find = (re) => {
    for (const t of texts) {
      const v = tbNumber(re, t);
      if (v !== null) return v;
    }
    return null;
  };
  const length = find(TB.length);
  const height = find(TB.height);
  if (!(length >= 100 && height >= 100)) return null;

  let mark = null;
  for (const t of texts) {
    const m = t.match(TB_MARK_RE) || t.match(DWG_NO_RE);
    if (m) {
      mark = m[1].toUpperCase().replace(/[-_]/g, "");
      break;
    }
  }
  if (!mark) return null;

  const thickness = find(TB.thickness);
  const area = find(TB.area);
  const weight = find(TB.weight);
  return {
    mark,
    qty: 1,
    width: Math.round(length),
    height: Math.round(height),
    thickness: thickness ? Math.round(thickness) : null,
    area: area && area > 0 && area < 1000 ? area : null,
    weight,
    openings: [],
  };
}

// ---------------------------------------------------------------- single-panel sheets
// Panel shop drawings without LENGTH/HEIGHT fields, e.g.:
//   mark "TP101" by the outline, a "PANEL INFO." box with "PANEL THICKNESS 150 mm" and
//   "NETT AREA SQUARE METRES 52.61", and the size only in dimension strings
//   (bottom 7180, vertical 7330, levels +45550 / +38220).

const MARK_TOKEN = /(?<![A-Za-z0-9])((?:TP|WP|EP|IP|PNL|PANEL|P|W)[-_ ]?\d{1,4}[A-Z]?)(?![A-Za-z0-9])/i;
const cleanMark = (m) => m.toUpperCase().replace(/^PANEL/, "P").replace(/^PNL/, "P").replace(/[-_ ]/g, "");

/** Panel mark from a file name like "TP101 - CONCRETE PANEL - Rev 0.PDF" or "P17_Rev_0.pdf". */
export function markFromFileName(name) {
  if (!name) return null;
  const m = String(name).replace(/\.pdf$/i, "").match(MARK_TOKEN);
  return m ? cleanMark(m[1]) : null;
}

const numIn = (str) => {
  const m = String(str).replace(/,(?=\d{3}\b)/g, "").match(/[-+]?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
};

/** The number written next to a label: same item, or the nearest number to its right / just below. */
function valueNear(items, labelRe, { decimals = "any", min = -Infinity, max = Infinity } = {}) {
  const labels = items.filter((it) => labelRe.test(it.str));
  let best = null;
  for (const L of labels) {
    // "NETT AREA 52.61" in one item
    const after = L.str.replace(labelRe, " ");
    const inline = numIn(after);
    if (inline !== null && inline >= min && inline <= max) return inline;
    const h = L.size || 8;
    for (const it of items) {
      if (it === L || !/^\s*[-+]?\d[\d,]*(?:\.\d+)?\s*(?:mm|m2|m²|m|t|mpa)?\s*$/i.test(it.str)) continue;
      const v = numIn(it.str);
      if (v === null || v < min || v > max) continue;
      if (decimals === "required" && !/\.\d/.test(it.str)) continue;
      const dx = it.x - L.x;
      const dy = L.y - it.y; // positive = below the label
      if (dx < -h || dx > 40 * h) continue; // to the right (or roughly under) the label
      if (dy < -1.6 * h || dy > 2.6 * h) continue; // same line, or the line below for two-line labels
      const dist = Math.hypot(dx / 4, dy * 2); // prefer same line, then nearest
      if (!best || dist < best.dist) best = { v, dist };
    }
  }
  return best ? best.v : null;
}

/**
 * Read a single-panel sheet from positioned text. Returns null unless the sheet
 * has a panel mark and at least an area or a usable width and height.
 */
export function extractSheetPanel(items, fileName = null) {
  const texts = items.map((it) => it.str);
  const has = (re) => texts.some((t) => re.test(t));
  // Only for sheets that look like a single-panel drawing.
  if (!has(/\b(AREA|THICKNESS|PANEL\s*INFO|SQUARE\s*METRES?)\b/i)) return null;

  // Mark: prefer one that is both on the sheet and in the file name.
  const fileMark = markFromFileName(fileName);
  const textMarks = texts.map((t) => t.match(MARK_TOKEN)).filter(Boolean).map((m) => cleanMark(m[1]));
  // A layout or schedule sheet names many panels - leave those to the other readers.
  if (new Set(textMarks).size > 3) return null;
  const mark = (fileMark && textMarks.includes(fileMark) && fileMark) || textMarks[0] || fileMark;
  if (!mark) return null;

  const area = valueNear(items, /\b(?:NETT|NET|GROSS)?\s*AREA\b|SQUARE\s*METRES?|\bm²|\bM2\b/i, { decimals: "required", min: 0.2, max: 400 });
  const thickness = valueNear(items, /THICKNESS|\bTHK\b/i, { min: 80, max: 500 });

  // Dimension strings: whole numbers on their own, split by text direction.
  const dims = { h: [], v: [], any: [] };
  const levels = [];
  for (const it of items) {
    const t = it.str.trim();
    if (/^\+\s?\d{3,6}(?:\.\d+)?$/.test(t)) {
      levels.push(Number(t.replace(/[+\s]/g, "")));
      continue;
    }
    if (!/^\d{1,2},?\d{3}$|^\d{3,5}$/.test(t)) continue;
    const v = Number(t.replace(/,/g, ""));
    if (v < 300 || v > 30000) continue;
    const a = Math.abs(((it.angle || 0) % 180 + 180) % 180); // 0 = horizontal, 90 = vertical
    if (a <= 10 || a >= 170) dims.h.push(v);
    else if (Math.abs(a - 90) <= 10) dims.v.push(v);
    dims.any.push(v);
  }
  if (levels.length >= 2) {
    const diff = Math.round(Math.max(...levels) - Math.min(...levels));
    if (diff >= 300 && diff <= 30000) dims.v.push(diff);
  }
  const top = (arr) => [...new Set(arr)].sort((a, b) => b - a).slice(0, 8);
  const W = top(dims.h.length ? dims.h : dims.any);
  const H = top(dims.v.length ? dims.v : dims.any);

  let width = null;
  let height = null;
  let checked = false;
  if (area) {
    // The panel's W x H must cover its nett area (openings make the nett area smaller).
    let best = null;
    for (const w of W) {
      for (const h of H) {
        const gross = (w * h) / 1e6;
        if (gross < area * 0.98 || gross > area * 1.6) continue;
        if (!best || gross < best.gross) best = { w, h, gross };
      }
    }
    if (best) {
      width = best.w;
      height = best.h;
      checked = true;
    }
  }
  if (!width && dims.h.length && dims.v.length) {
    width = W[0];
    height = H[0];
  }
  if (!area && !(width && height)) return null;
  return {
    mark,
    qty: 1,
    width,
    height,
    thickness: thickness ? Math.round(thickness) : null,
    area: area || null,
    openings: [],
    confidence: width && height ? (checked || !area ? "" : "low") : "low",
    checked,
  };
}

/** Extract candidate panels from the pages' text. */
export function extractPanels(pages) {
  const byMark = new Map();
  const allLines = [];

  for (const pg of pages) {
    const lines = groupLines(pg.items);
    lines.forEach((l) => allLines.push({ page: pg.page, text: l.text }));

    // Shop drawing with a title block: trust it and skip the loose heuristics,
    // which would otherwise pick up hardware codes and dimension strings.
    const tb = extractTitleBlock(lines);
    if (tb) {
      const key = tb.mark;
      const candidate = {
        ...tb,
        page: pg.page,
        file: pg.file || null,
        source: `${pg.file ? pg.file + " · " : ""}title block${tb.area ? ` · ${tb.area} m²` : ""}`,
        titleBlock: true,
      };
      if (!byMark.has(key) || !byMark.get(key).titleBlock) byMark.set(key, candidate);
      continue;
    }

    const sheet = extractSheetPanel(pg.items, pg.file);
    if (sheet) {
      const key = sheet.mark;
      const what = [sheet.area && `${sheet.area} m²`, sheet.checked && "size matches area", !sheet.width && "size not found - enter it"].filter(Boolean).join(" · ");
      const candidate = {
        ...sheet,
        page: pg.page,
        file: pg.file || null,
        source: `${pg.file ? pg.file + " · " : ""}panel sheet${what ? " · " + what : ""}`,
        titleBlock: true,
      };
      if (!byMark.has(key) || !byMark.get(key).titleBlock) byMark.set(key, candidate);
      continue;
    }

    for (let li = 0; li < lines.length; li++) {
      const text = lines[li].text;
      const marks = [...text.matchAll(MARK_RE)];
      if (!marks.length) continue;

      marks.forEach((m, mi) => {
        const mark = normaliseMark(m[1], m[2]);
        // Text belonging to this mark: up to the next mark on the line.
        const end = mi + 1 < marks.length ? marks[mi + 1].index : text.length;
        let segment = text.slice(m.index + m[0].length, end);
        let dims = dimsFromText(segment);
        // Elevation labels often put the size on the next line ("P12" / "6000 x 8400").
        if (!dims && marks.length === 1 && li + 1 < lines.length && !MARK_TEST.test(lines[li + 1].text)) {
          segment += " " + lines[li + 1].text;
          dims = dimsFromText(lines[li + 1].text);
        }

        const qtyMatch = segment.match(QTY_RE);
        const qty = qtyMatch ? Number(qtyMatch[1] || qtyMatch[2] || qtyMatch[3]) : 1;
        const openings = openingsFromText(segment);

        const existing = byMark.get(mark);
        if (existing?.titleBlock) return;
        const candidate = {
          mark,
          qty: qty > 0 ? qty : 1,
          width: dims?.width ?? null,
          height: dims?.height ?? null,
          thickness: dims?.thickness ?? null,
          openings,
          area: null,
          page: pg.page,
          file: pg.file || null,
          source: (m[0] + segment).trim().slice(0, 140),
        };
        // Same mark appears on plans, elevations and schedules: keep the
        // occurrence with the most information.
        if (!existing || score(candidate) > score(existing)) byMark.set(mark, candidate);
        else if (existing && !existing.openings.length && openings.length) existing.openings = openings;
      });
    }
  }

  const panels = [...byMark.values()].sort((a, b) => markSort(a.mark, b.mark));
  return { panels, lines: allLines };
}

function score(p) {
  return (p.width ? 2 : 0) + (p.height ? 2 : 0) + (p.thickness ? 1 : 0) + (p.openings.length ? 1 : 0) + (p.qty > 1 ? 1 : 0);
}

function markSort(a, b) {
  const pa = a.match(/^([A-Z]+)(\d+)(.*)$/) || [a, a, 0, ""];
  const pb = b.match(/^([A-Z]+)(\d+)(.*)$/) || [b, b, 0, ""];
  return pa[1].localeCompare(pb[1]) || Number(pa[2]) - Number(pb[2]) || pa[3].localeCompare(pb[3]);
}
