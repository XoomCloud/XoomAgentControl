import { DEFAULT_SETTINGS, quote, parseOpenings, formatOpenings, round, markCompare } from "./calc.js";
import { extractPanels } from "./parser.js";

// pdf.js is hosted with the site (legacy build, so older Safari/Edge work too) and
// loaded on first upload. If it fails, the rest of the calculator keeps working.
let pdfjsPromise = null;
function loadPdfjs() {
  pdfjsPromise ??= import("../vendor/pdfjs/pdf.min.mjs").then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;
    return lib;
  });
  pdfjsPromise.catch(() => (pdfjsPromise = null));
  return pdfjsPromise;
}

const STORE_KEY = "tilt-patch-calc:v1";
const KEY_STORE = "tilt-patch-calc:anthropic-key";
const MM_PER_PT = 25.4 / 72;
const MAX_AI_BYTES = 30 * 1024 * 1024;

const $ = (id) => document.getElementById(id);
const money = new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" });
const num = (n, dp = 2) => (Number(n) || 0).toLocaleString("en-AU", { minimumFractionDigits: dp, maximumFractionDigits: dp });
let nextId = 1;
const uid = () => `p${Date.now().toString(36)}${(nextId++).toString(36)}`;

// ---------------------------------------------------------------- state
const state = load() || {
  job: { client: "", name: "", quote: "", date: new Date().toISOString().slice(0, 10) },
  settings: { ...DEFAULT_SETTINGS },
  panels: [],
};
state.settings = { ...DEFAULT_SETTINGS, ...state.settings };
state.jointOverrides ||= {}; // per-joint edits: { "P17|P18": { include, length } }
state.extraJoints ||= []; // joints added by hand: [{ id, a, b, length }]
const jointOpts = () => ({ overrides: state.jointOverrides, extra: state.extraJoints });

// Uploaded drawings. A job is often one PDF per panel, so several files can be loaded.
const doc = { files: [], current: 0, page: 1, zoom: 1, mmPerPt: null };
const active = () => doc.files[doc.current] || null;
const allPages = () => doc.files.flatMap((f) => f.pages.map((pg) => ({ ...pg, file: f.name })));

function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
let saveTimer = null;
function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
  } catch {
    /* storage unavailable - app still works for this session */
  }
}
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 250);
}
// Don't lose the last edit when the tab is closed or reloaded straight after it.
window.addEventListener("pagehide", () => saveTimer && saveNow());
document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && saveTimer && saveNow());

function toast(msg, ms = 2600) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}

function setStatus(msg, kind = "") {
  const el = $("file-status");
  el.hidden = !msg;
  el.className = `status ${kind}`;
  el.textContent = msg || "";
}

// ---------------------------------------------------------------- job + settings binding
const jobFields = { "job-client": "client", "job-name": "name", "job-quote": "quote", "job-date": "date" };
for (const [id, key] of Object.entries(jobFields)) {
  const el = $(id);
  el.value = state.job[key] || "";
  el.addEventListener("input", () => {
    state.job[key] = el.value;
    save();
  });
}

const checkSettings = {
  "charge-linear": "chargeLinear",
  "charge-area": "chargeArea",
  "closed-loop": "closedLoop",
  "charge-top": "chargeTop",
  "charge-bottom": "chargeBottom",
  "deduct-openings": "deductOpenings",
  "use-drawing-area": "useDrawingArea",
  gst: "gst",
};
const valueSettings = {
  "linear-rate": "linearRate",
  "area-rate": "areaRate",
  "minimum-charge": "minimumCharge",
  "gst-rate": "gstRate",
  faces: "faces",
};
for (const [id, key] of Object.entries(checkSettings)) {
  const el = $(id);
  el.checked = !!state.settings[key];
  el.addEventListener("change", () => {
    state.settings[key] = el.checked;
    onSettingsChanged();
  });
}
for (const [id, key] of Object.entries(valueSettings)) {
  const el = $(id);
  el.value = state.settings[key] || (key === "faces" ? "1" : "");
  el.addEventListener("input", () => {
    state.settings[key] = el.value === "" ? 0 : Number(el.value);
    onSettingsChanged();
  });
}

function onSettingsChanged() {
  const s = state.settings;
  $("rate-linear-box").classList.toggle("off", !s.chargeLinear);
  $("rate-area-box").classList.toggle("off", !s.chargeArea);
  $("rate-warning").hidden = s.chargeLinear || s.chargeArea;
  $("gst-rate").disabled = !s.gst;
  const table = $("panel-table");
  table.classList.toggle("hide-linear", !s.chargeLinear);
  table.classList.toggle("hide-area", !s.chargeArea);
  updateCalcs();
  save();
}

// ---------------------------------------------------------------- panels table
function blankPanel(extra = {}) {
  return { id: uid(), mark: "", qty: 1, width: "", height: "", thickness: "", area: "", openings: "", source: "", page: null, file: null, confidence: "", ...extra };
}

function normalisePanel(p) {
  return blankPanel({
    mark: p.mark || "",
    qty: p.qty || 1,
    width: p.width ?? "",
    height: p.height ?? "",
    thickness: p.thickness ?? "",
    area: p.area ?? "",
    openings: Array.isArray(p.openings) ? formatOpenings(p.openings) : p.openings || "",
    source: p.source || "",
    page: p.page ?? null,
    file: p.file ?? null,
    confidence: p.confidence || "",
    rect: p.rect || null,
  });
}

function cell(inner, cls = "") {
  const td = document.createElement("td");
  if (cls) td.className = cls;
  if (typeof inner === "string") td.innerHTML = inner;
  else if (inner) td.append(inner);
  return td;
}

function input(panel, field, cls, type = "text") {
  const el = document.createElement("input");
  el.type = type;
  el.className = cls;
  el.value = panel[field] ?? "";
  if (type === "number") {
    el.min = "0";
    el.step = "any";
    el.inputMode = "decimal";
  }
  el.setAttribute("aria-label", field);
  el.addEventListener("input", () => {
    panel[field] = type === "number" ? (el.value === "" ? "" : Number(el.value)) : el.value;
    if (field === "openings") el.classList.toggle("invalid", !openingsValid(el.value));
    if (field === "width" || field === "height") panel.confidence = panel.confidence === "low" ? "edited" : panel.confidence;
    updateCalcs();
    save();
  });
  return el;
}

function openingsValid(text) {
  const parts = String(text).split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
  return parts.length === parseOpenings(text).length;
}

function renderTable() {
  const body = $("panel-body");
  body.innerHTML = "";
  for (const p of state.panels) {
    const tr = document.createElement("tr");
    tr.dataset.id = p.id;
    if (p.confidence === "low" || !p.width || !p.height) tr.classList.add("low");

    const markTd = cell(input(p, "mark", "mark"));
    if (p.source) {
      const src = document.createElement("span");
      src.className = "src";
      src.title = p.source;
      src.textContent = p.source;
      markTd.append(src);
    }
    tr.append(
      markTd,
      cell(input(p, "qty", "qty num", "number"), "num"),
      cell(input(p, "width", "dim num", "number"), "num"),
      cell(input(p, "height", "dim num", "number"), "num"),
      cell(input(p, "thickness", "thk num", "number"), "num"),
      cell(input(p, "area", "area num", "number"), "num col-area"),
      cell(input(p, "openings", "open")),
      cell("", "num calc col-linear c-lm"),
      cell("", "num calc col-area c-m2"),
      cell("", "num col-linear c-lcost"),
      cell("", "num col-area c-acost"),
      cell("", "num total-cell c-total"),
    );
    const del = document.createElement("button");
    del.type = "button";
    del.className = "icon-btn";
    del.title = "Remove panel";
    del.setAttribute("aria-label", `Remove panel ${p.mark}`);
    del.textContent = "✕";
    del.addEventListener("click", () => {
      state.panels = state.panels.filter((x) => x.id !== p.id);
      renderTable();
      save();
    });
    tr.append(cell(del, "no-print"));
    body.append(tr);
  }
  $("empty-state").hidden = state.panels.length > 0;
  updateCalcs();
  drawOverlay();
}

// ---------------------------------------------------------------- joints
let jointSignature = "";
function renderJoints(joints) {
  $("joint-count-badge").textContent = joints.filter((j) => j.include && j.length > 0).length;
  $("joints-empty").hidden = joints.length > 0;
  $("joints-card").hidden = !state.settings.chargeLinear;
  const body = $("joint-body");
  const sig = joints.map((j) => j.key).join(",");
  if (sig !== jointSignature) {
    // Structure changed (panels added/removed/renamed): rebuild the rows.
    jointSignature = sig;
    body.innerHTML = "";
    for (const j of joints) {
      const tr = document.createElement("tr");
      tr.dataset.key = j.key;
      const inc = document.createElement("input");
      inc.type = "checkbox";
      inc.setAttribute("aria-label", `Charge joint ${j.a} to ${j.b}`);
      inc.addEventListener("change", () => {
        if (j.manual) return;
        const o = (state.jointOverrides[j.key] ||= {});
        if (inc.checked) delete o.include;
        else o.include = false;
        cleanOverride(j.key);
        updateCalcs();
        save();
      });
      const len = document.createElement("input");
      len.type = "number";
      len.min = "0";
      len.step = "any";
      len.inputMode = "decimal";
      len.className = "num";
      len.setAttribute("aria-label", `Length of joint ${j.a} to ${j.b} in mm`);
      len.addEventListener("input", () => {
        const v = len.value === "" ? null : Number(len.value);
        if (j.manual) {
          const x = state.extraJoints.find((e) => e.id === j.manualId);
          if (x) x.length = v > 0 ? v : null;
        } else {
          const o = (state.jointOverrides[j.key] ||= {});
          if (v > 0) o.length = v;
          else delete o.length;
          cleanOverride(j.key);
        }
        updateCalcs();
        save();
      });
      const name = document.createElement("span");
      name.textContent = `${j.a} ↔ ${j.b}`;
      const nameTd = cell(name);
      if (j.manual) nameTd.insertAdjacentHTML("beforeend", '<span class="tag">added</span>');
      const del = document.createElement("button");
      del.type = "button";
      del.className = "icon-btn";
      del.textContent = "✕";
      del.title = "Remove this joint";
      del.hidden = !j.manual;
      del.addEventListener("click", () => {
        state.extraJoints = state.extraJoints.filter((e) => e.id !== j.manualId);
        updateCalcs();
        save();
      });
      tr.append(cell(inc, "no-print"), nameTd, cell(len, "num"), cell("", "num calc j-lm"), cell(del, "no-print"));
      body.append(tr);
    }
    updateJointPickers();
  }
  // Refresh values in place so typing in a length box keeps focus.
  joints.forEach((j, i) => {
    const tr = body.children[i];
    if (!tr) return;
    const [inc, len] = tr.querySelectorAll("input");
    inc.checked = j.include;
    inc.disabled = j.manual;
    len.placeholder = String(Math.round(j.defaultLength));
    if (document.activeElement !== len) len.value = j.manual ? (j.length > 0 && j.length !== j.defaultLength ? j.length : "") : j.edited ? j.length : "";
    tr.classList.toggle("off", !j.include);
    tr.querySelector(".j-lm").textContent = num(j.include ? j.length / 1000 : 0);
  });
}

function cleanOverride(key) {
  const o = state.jointOverrides[key];
  if (o && !Object.keys(o).length) delete state.jointOverrides[key];
}

function updateJointPickers() {
  const marks = [...new Set(state.panels.map((p) => String(p.mark || "").trim()).filter(Boolean))].sort(markCompare);
  for (const id of ["joint-a", "joint-b"]) {
    const sel = $(id);
    const prev = sel.value;
    sel.innerHTML = "";
    for (const m of marks) {
      const o = document.createElement("option");
      o.value = o.textContent = m;
      sel.append(o);
    }
    if (marks.includes(prev)) sel.value = prev;
  }
  if (marks.length > 1 && $("joint-a").value === $("joint-b").value) $("joint-b").value = marks[1];
}

$("btn-add-joint").addEventListener("click", () => {
  const a = $("joint-a").value;
  const b = $("joint-b").value;
  if (!a || !b) return toast("Add panels first.");
  const len = Number($("joint-len").value);
  state.extraJoints.push({ id: uid(), a, b, length: len > 0 ? len : null });
  $("joint-len").value = "";
  updateCalcs();
  save();
});
$("btn-reset-joints").addEventListener("click", () => {
  if (!Object.keys(state.jointOverrides).length && !state.extraJoints.length) return toast("Joints are already as worked out from the panels.");
  if (!confirm("Undo your joint changes (unticked joints, edited lengths and added joints)?")) return;
  state.jointOverrides = {};
  state.extraJoints = [];
  updateCalcs();
  save();
});

function updateCalcs() {
  const s = state.settings;
  const q = quote(state.panels, s, jointOpts());
  renderJoints(q.joints);
  const rows = $("panel-body").children;
  q.lines.forEach((l, i) => {
    const tr = rows[i];
    if (!tr) return;
    tr.querySelector(".c-lm").textContent = num(l.linearM);
    const m2 = tr.querySelector(".c-m2");
    m2.textContent = num(l.areaM2);
    m2.classList.toggle("dwg", !!l.areaFromDrawing);
    m2.title = l.areaFromDrawing ? "Area taken from the drawing" : "Worked out from width × height";
    tr.querySelector(".c-lcost").textContent = money.format(l.linearCost);
    tr.querySelector(".c-acost").textContent = money.format(l.areaCost);
    tr.querySelector(".c-total").textContent = money.format(l.total);
    tr.classList.toggle("low", l.confidence === "low" || !l.width || !l.height);
  });

  $("panel-count-badge").textContent = q.panelCount;
  $("s-panels").textContent = q.panelCount;
  $("s-linear").textContent = `${num(q.totalLinearM, 1)} lm`;
  $("s-linear-label").textContent = s.chargeTop || s.chargeBottom ? "Linear metres" : `${q.jointCount} joint${q.jointCount === 1 ? "" : "s"}`;
  $("s-area").textContent = `${num(q.totalAreaM2, 1)} m²`;
  $("t-linear-row").hidden = !s.chargeLinear;
  $("t-area-row").hidden = !s.chargeArea;
  const extraEdges = [s.chargeTop && "tops", s.chargeBottom && "bottoms"].filter(Boolean).join(" & ");
  $("t-linear-label").textContent =
    `Joint patching - ${q.jointCount} joint${q.jointCount === 1 ? "" : "s"} (${num(q.jointLm, 1)} lm)` +
    (extraEdges ? ` + panel ${extraEdges} (${num(q.topBottomLm, 1)} lm)` : "") +
    ` = ${num(q.totalLinearM, 1)} lm @ ${money.format(s.linearRate || 0)}`;
  $("t-area-label").textContent = `Surface patching - ${num(q.totalAreaM2, 1)} m² @ ${money.format(s.areaRate || 0)}`;
  $("t-linear").textContent = money.format(q.linearCost);
  $("t-area").textContent = money.format(q.areaCost);
  $("t-min-row").hidden = !q.minimumApplied;
  $("t-sub").textContent = money.format(q.subtotal);
  $("t-gst-row").hidden = !s.gst;
  $("t-gst-label").textContent = `GST (${s.gstRate || 0}%)`;
  $("t-gst").textContent = money.format(q.gst);
  $("t-total").textContent = money.format(q.total);
  return q;
}

function addPanels(found, label) {
  if (!found.length) return;
  let replace = false;
  if (state.panels.length) {
    replace = confirm(
      `Found ${found.length} panel marks (${label}).\n\nOK = replace the ${state.panels.length} panels already in the table\nCancel = add them to the table`,
    );
  }
  const fresh = found.map(normalisePanel);
  state.panels = replace ? fresh : [...state.panels, ...fresh];
  renderTable();
  save();
  $("panel-table").scrollIntoView({ behavior: "smooth", block: "start" });
}

$("btn-add").addEventListener("click", () => {
  state.panels.push(blankPanel({ mark: `P${state.panels.length + 1}` }));
  renderTable();
  save();
  $("panel-body").lastElementChild?.querySelector("input.dim")?.focus();
});
$("btn-clear").addEventListener("click", () => {
  if (state.panels.length && confirm("Remove all panels from the table?")) {
    state.panels = [];
    renderTable();
    save();
  }
});
$("btn-new-job").addEventListener("click", () => {
  if (!confirm("Start a new job? Panels and job details are cleared; your rates are kept.")) return;
  state.panels = [];
  state.jointOverrides = {};
  state.extraJoints = [];
  state.job = { client: "", name: "", quote: "", date: new Date().toISOString().slice(0, 10) };
  for (const [id, key] of Object.entries(jobFields)) $(id).value = state.job[key];
  renderTable();
  save();
});

// ---------------------------------------------------------------- PDF upload
const dz = $("dropzone");
const fileInput = $("file-input");
dz.addEventListener("click", () => fileInput.click());
dz.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    fileInput.click();
  }
});
dz.addEventListener("dragover", (e) => {
  e.preventDefault();
  dz.classList.add("drag");
});
dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
dz.addEventListener("drop", (e) => {
  e.preventDefault();
  dz.classList.remove("drag");
  if (e.dataTransfer.files?.length) openFiles([...e.dataTransfer.files]);
});
fileInput.addEventListener("change", () => {
  if (fileInput.files.length) openFiles([...fileInput.files]);
  fileInput.value = "";
});

async function readPdf(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const pdfjsLib = await loadPdfjs();
  const pdf = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  const pages = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const tc = await page.getTextContent();
    const items = tc.items
      .filter((it) => "str" in it)
      .map((it) => {
        const [a, b, c, d, e, f] = it.transform;
        // angle: 0 = normal text, ±90 = vertical dimension text; size = text height
        return { str: it.str, x: e, y: f, angle: Math.round((Math.atan2(b, a) * 180) / Math.PI), size: Math.hypot(c, d) };
      });
    pages.push({ page: i, items });
  }
  const textItems = pages.reduce((n, pg) => n + pg.items.length, 0);
  return { name: file.name, size: file.size, bytes, pdf, pages, scanned: textItems < pdf.numPages * 5 };
}

/** Load one or more drawing PDFs (a job is often one PDF per panel). */
async function openFiles(fileList) {
  const pdfs = fileList.filter((f) => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name));
  if (!pdfs.length) return setStatus("Please choose PDF files.", "error");
  const added = [];
  const failed = [];
  for (const [i, file] of pdfs.entries()) {
    // Uploading a file again re-reads it (replaces the earlier copy).
    const dup = doc.files.findIndex((f) => f.name === file.name && f.size === file.size);
    if (dup >= 0) doc.files.splice(dup, 1);
    setStatus(`Reading ${file.name} (${i + 1} of ${pdfs.length})…`, "busy");
    try {
      const f = await readPdf(file);
      doc.files.push(f);
      added.push(f);
    } catch (err) {
      console.error(err);
      failed.push(file.name);
      failed.reason = /import|module|fetch|dynamically/i.test(String(err?.message))
        ? "The PDF reader couldn't load - check your internet connection and refresh the page."
        : `(${err?.message || err})`;
    }
  }
  $("detect-actions").hidden = !doc.files.length;
  $("ai-notes").hidden = true;
  doc.current = Math.min(doc.current, Math.max(0, doc.files.length - 1));
  updateFileSelect();
  if (!added.length) {
    return setStatus(`Couldn't open ${failed.join(", ")}. ${failed.reason || ""}`, "error");
  }

  // Quick read the new files straight away; scanned sheets need the AI read.
  const readable = added.filter((f) => !f.scanned);
  const scanned = added.filter((f) => f.scanned);
  let found = [];
  let merged = { added: 0, updated: 0 };
  if (readable.length) {
    found = extractPanels(readable.flatMap((f) => f.pages.map((pg) => ({ ...pg, file: f.name })))).panels;
    merged = mergePanels(found);
  }
  const pageCount = added.reduce((n, f) => n + f.pdf.numPages, 0);
  const missing = found.filter((p) => !p.width || !p.height).length;
  setStatus(
    `Loaded ${added.length} drawing${added.length > 1 ? "s" : ""} (${pageCount} page${pageCount > 1 ? "s" : ""}); ${doc.files.length} in this job. ` +
      (found.length
        ? `Quick read found ${found.length} panel${found.length > 1 ? "s" : ""}` +
          (merged.updated ? ` (${merged.added} added, ${merged.updated} already in the table - updated)` : "") +
          `${missing ? `, ${missing} without full sizes` : ""}. `
        : "") +
      (scanned.length
        ? `${scanned.length} drawing${scanned.length > 1 ? "s have" : " has"} no readable text (scanned, or the CAD program saved the lettering as lines) - use the AI read or measure manually: ${scanned
            .slice(0, 5)
            .map((f) => f.name)
            .join(", ")}${scanned.length > 5 ? "…" : ""}. `
        : "") +
      (readable.length && !found.length ? "No panel marks found in the text - try the AI read. " : "") +
      (failed.length ? `Couldn't open: ${failed.join(", ")}.` : ""),
    failed.length ? "error" : "",
  );
}

/**
 * Add newly read panels. A mark that's already in the table is updated with
 * the values read from the drawing (qty and openings typed in by hand are kept).
 */
function mergePanels(found) {
  if (!found.length) return { added: 0, updated: 0 };
  let added = 0;
  let updated = 0;
  for (const p of found) {
    const row = normalisePanel(p);
    const existing = state.panels.find((x) => String(x.mark).toUpperCase() === String(row.mark).toUpperCase());
    if (!existing) {
      state.panels.push(row);
      added++;
      continue;
    }
    for (const k of ["width", "height", "thickness", "area", "source", "page", "file", "confidence"]) {
      if (row[k] !== "" && row[k] !== null && row[k] !== undefined) existing[k] = row[k];
    }
    if (!existing.openings && row.openings) existing.openings = row.openings;
    updated++;
  }
  state.panels.sort((a, b) => String(a.mark).localeCompare(String(b.mark), "en", { numeric: true }));
  renderTable();
  save();
  return { added, updated };
}

function runQuickRead() {
  if (!doc.files.length) return toast("Upload drawings first.");
  const { panels } = extractPanels(allPages());
  if (!panels.length) return toast("No panel marks found in the text. Try the AI read or measure manually.", 4000);
  const withDims = panels.filter((p) => p.width && p.height).length;
  toast(`Quick read: ${panels.length} panels, ${withDims} with sizes. Check them in the table.`, 4500);
  addPanels(panels, "quick read");
}
$("btn-quick").addEventListener("click", () => runQuickRead());

function updateFileSelect() {
  const sel = $("file-select");
  sel.innerHTML = "";
  doc.files.forEach((f, i) => {
    const o = document.createElement("option");
    o.value = String(i);
    o.textContent = f.name;
    sel.append(o);
  });
  sel.value = String(doc.current);
  sel.hidden = doc.files.length < 2;
}

// ---------------------------------------------------------------- AI read
const keyInput = $("api-key");
const rememberKey = $("remember-key");
try {
  const k = localStorage.getItem(KEY_STORE);
  if (k) {
    keyInput.value = k;
    rememberKey.checked = true;
  }
} catch {
  /* ignore */
}
function persistKey() {
  try {
    if (rememberKey.checked && keyInput.value) localStorage.setItem(KEY_STORE, keyInput.value.trim());
    else localStorage.removeItem(KEY_STORE);
  } catch {
    /* ignore */
  }
}
rememberKey.addEventListener("change", persistKey);
keyInput.addEventListener("change", persistKey);

function bytesToBase64(bytes) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(new Blob([bytes], { type: "application/pdf" }));
  });
}

/** Split the loaded drawings into request-sized batches. */
function aiBatches(files) {
  const batches = [];
  let cur = [];
  let bytes = 0;
  for (const f of files) {
    if (cur.length && (cur.length >= 20 || bytes + f.bytes.byteLength > MAX_AI_BYTES)) {
      batches.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(f);
    bytes += f.bytes.byteLength;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

$("btn-ai").addEventListener("click", async () => {
  if (!doc.files.length) return toast("Upload a PDF first.");
  const apiKey = keyInput.value.trim();
  if (!apiKey) {
    keyInput.focus();
    return toast("Enter your Anthropic API key to use the AI read.");
  }
  const tooBig = doc.files.find((f) => f.bytes.byteLength > MAX_AI_BYTES);
  if (tooBig) {
    return setStatus(`${tooBig.name} is over 30 MB - the AI reader can't take it in one go. Split it or upload only the panel sheets.`, "error");
  }
  persistKey();
  const btn = $("btn-ai");
  btn.disabled = true;
  setStatus("Loading AI reader…", "busy");
  try {
    const ai = await import("./ai.js");
    try {
      const batches = aiBatches(doc.files);
      const panels = [];
      const notes = [];
      for (const [bi, batch] of batches.entries()) {
        const pdfs = [];
        for (const f of batch) pdfs.push({ name: f.name, base64: await bytesToBase64(f.bytes) });
        const prefix = batches.length > 1 ? `Batch ${bi + 1} of ${batches.length}: ` : "";
        const res = await ai.readDrawingWithClaude({ apiKey, pdfs, onProgress: (m) => setStatus(prefix + m, "busy") });
        panels.push(...res.panels);
        if (res.notes) notes.push(res.notes);
      }
      const low = panels.filter((p) => p.confidence === "low").length;
      setStatus(`AI read complete: ${panels.length} panels${low ? `, ${low} flagged low confidence (highlighted)` : ""}.`);
      const notesEl = $("ai-notes");
      notesEl.hidden = !notes.length;
      notesEl.textContent = notes.length ? `Notes from the AI read:\n${notes.join("\n")}` : "";
      if (panels.length) addPanels(panels, "AI read");
      else toast("The AI read didn't find any panels in these drawings.", 4000);
    } catch (err) {
      console.error(err);
      setStatus(ai.describeError(err), "error");
    }
  } catch (err) {
    console.error(err);
    setStatus("Couldn't load the AI reader - check your internet connection.", "error");
  } finally {
    btn.disabled = false;
  }
});

// ---------------------------------------------------------------- viewer + measuring
const pdfCanvas = $("pdf-canvas");
const overlay = $("overlay-canvas");
const octx = overlay.getContext("2d");
let renderScale = 1; // canvas px per PDF point (CSS px)
let tool = null; // "calibrate" | "measure" | "line"
let drag = null;
let calibPts = [];
let renderTask = null;

$("btn-show-viewer").addEventListener("click", async () => {
  if (!active()) return toast("Upload a PDF first.");
  $("viewer").hidden = false;
  await renderPage();
  $("viewer").scrollIntoView({ behavior: "smooth", block: "start" });
});

async function renderPage() {
  const f = active();
  if (!f) return;
  const page = await f.pdf.getPage(doc.page);
  const base = page.getViewport({ scale: 1 });
  const fit = Math.min(1.6, (($("viewer").clientWidth || 900) - 30) / base.width);
  renderScale = fit * doc.zoom;
  const vp = page.getViewport({ scale: renderScale });
  const dpr = window.devicePixelRatio || 1;
  for (const c of [pdfCanvas, overlay]) {
    c.width = Math.floor(vp.width * dpr);
    c.height = Math.floor(vp.height * dpr);
    c.style.width = `${Math.floor(vp.width)}px`;
    c.style.height = `${Math.floor(vp.height)}px`;
  }
  renderTask?.cancel();
  renderTask = page.render({
    canvas: pdfCanvas,
    canvasContext: pdfCanvas.getContext("2d"),
    viewport: vp,
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
  });
  try {
    await renderTask.promise;
  } catch (e) {
    if (e?.name !== "RenderingCancelledException") throw e;
  }
  $("pg-label").textContent = `Page ${doc.page} / ${f.pdf.numPages}`;
  $("zoom-label").textContent = `${Math.round(doc.zoom * 100)}%`;
  drawOverlay();
}

$("file-select").addEventListener("change", (e) => {
  doc.current = Number(e.target.value) || 0;
  doc.page = 1;
  renderPage();
});
$("pg-prev").addEventListener("click", () => {
  if (doc.page > 1) {
    doc.page--;
    renderPage();
  }
});
$("pg-next").addEventListener("click", () => {
  if (active() && doc.page < active().pdf.numPages) {
    doc.page++;
    renderPage();
  }
});
$("zoom-in").addEventListener("click", () => {
  doc.zoom = Math.min(6, doc.zoom * 1.25);
  renderPage();
});
$("zoom-out").addEventListener("click", () => {
  doc.zoom = Math.max(0.3, doc.zoom / 1.25);
  renderPage();
});

$("scale-denom").addEventListener("input", (e) => {
  const n = Number(e.target.value);
  doc.mmPerPt = n > 0 ? n * MM_PER_PT : null;
  updateScaleLabel("from drawing scale");
});
function updateScaleLabel(how) {
  $("scale-label").textContent = doc.mmPerPt ? `≈1:${Math.round(doc.mmPerPt / MM_PER_PT)} (${how})` : "No scale set";
}

function setTool(t) {
  tool = tool === t ? null : t;
  calibPts = [];
  drag = null;
  $("tool-calibrate").classList.toggle("active", tool === "calibrate");
  $("tool-measure").classList.toggle("active", tool === "measure");
  $("tool-line").classList.toggle("active", tool === "line");
  overlay.classList.toggle("tool-on", !!tool);
  const hints = {
    calibrate: "Calibrate: click the two ends of a dimension you know (e.g. a dimension string), then enter its real length.",
    measure: "Measure panel: drag a box from one corner of the panel to the opposite corner.",
    line: "Measure line: drag along any edge to read its length.",
  };
  $("viewer-hint").textContent = tool ? hints[tool] : "Choose a tool above. Scroll to pan.";
  if ((tool === "measure" || tool === "line") && !doc.mmPerPt) toast("Set the drawing scale or calibrate first.", 3500);
  drawOverlay();
}
$("tool-calibrate").addEventListener("click", () => setTool("calibrate"));
$("tool-measure").addEventListener("click", () => setTool("measure"));
$("tool-line").addEventListener("click", () => setTool("line"));

function ptFromEvent(e) {
  const r = overlay.getBoundingClientRect();
  return { x: (e.clientX - r.left) / renderScale, y: (e.clientY - r.top) / renderScale };
}

overlay.addEventListener("pointerdown", (e) => {
  if (!tool) return;
  const p = ptFromEvent(e);
  if (tool === "calibrate") {
    calibPts.push(p);
    if (calibPts.length === 2) finishCalibration();
    drawOverlay();
    return;
  }
  overlay.setPointerCapture(e.pointerId);
  drag = { a: p, b: p };
});
overlay.addEventListener("pointermove", (e) => {
  if (!drag) return;
  drag.b = ptFromEvent(e);
  drawOverlay();
});
overlay.addEventListener("pointerup", (e) => {
  if (!drag) return;
  drag.b = ptFromEvent(e);
  const d = drag;
  drag = null;
  if (!doc.mmPerPt) {
    drawOverlay();
    return toast("Set the drawing scale or calibrate first.", 3500);
  }
  const wPt = Math.abs(d.b.x - d.a.x);
  const hPt = Math.abs(d.b.y - d.a.y);
  if (tool === "line") {
    const len = Math.hypot(wPt, hPt) * doc.mmPerPt;
    toast(`Length ≈ ${Math.round(len).toLocaleString("en-AU")} mm`, 5000);
    drawOverlay();
    return;
  }
  if (wPt < 3 || hPt < 3) return drawOverlay();
  const width = Math.round(wPt * doc.mmPerPt / 10) * 10;
  const height = Math.round(hPt * doc.mmPerPt / 10) * 10;
  const mark = prompt(`Measured panel ≈ ${width} x ${height} mm.\n\nPanel mark (and adjust sizes in the table if needed):`, `P${state.panels.length + 1}`);
  if (mark === null) return drawOverlay();
  state.panels.push(
    blankPanel({
      mark: mark.trim() || `P${state.panels.length + 1}`,
      width,
      height,
      page: doc.page,
      file: active()?.name || null,
      source: `${active()?.name ? active().name + " · " : ""}measured on drawing`,
      rect: { file: active()?.name || null, page: doc.page, x: Math.min(d.a.x, d.b.x), y: Math.min(d.a.y, d.b.y), w: wPt, h: hPt },
    }),
  );
  renderTable();
  save();
  toast(`Added ${mark || "panel"} - ${width} x ${height} mm`);
});

function finishCalibration() {
  const [a, b] = calibPts;
  const lenPt = Math.hypot(b.x - a.x, b.y - a.y);
  calibPts = [];
  if (lenPt < 2) return;
  const real = prompt("Real length of that line in millimetres:", "");
  const mm = Number(String(real || "").replace(/[, ]/g, ""));
  if (mm > 0) {
    doc.mmPerPt = mm / lenPt;
    $("scale-denom").value = Math.round(doc.mmPerPt / MM_PER_PT);
    updateScaleLabel("calibrated");
    toast("Scale calibrated. Now use Measure panel.");
    setTool("measure");
  }
}

function drawOverlay() {
  if ($("viewer").hidden) return;
  const dpr = window.devicePixelRatio || 1;
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.clearRect(0, 0, overlay.width, overlay.height);
  const S = renderScale;
  const accent = "#d9661f";
  octx.lineWidth = 2;
  octx.font = "600 12px system-ui, sans-serif";

  for (const p of state.panels) {
    const r = p.rect;
    if (!r || r.page !== doc.page || (r.file && r.file !== active()?.name)) continue;
    octx.fillStyle = "rgba(217,102,31,.12)";
    octx.strokeStyle = accent;
    octx.fillRect(r.x * S, r.y * S, r.w * S, r.h * S);
    octx.strokeRect(r.x * S, r.y * S, r.w * S, r.h * S);
    octx.fillStyle = accent;
    octx.fillText(p.mark || "", r.x * S + 4, r.y * S + 14);
  }
  if (drag) {
    const { a, b } = drag;
    octx.strokeStyle = "#1565c0";
    octx.setLineDash([6, 4]);
    if (tool === "line") {
      octx.beginPath();
      octx.moveTo(a.x * S, a.y * S);
      octx.lineTo(b.x * S, b.y * S);
      octx.stroke();
    } else {
      octx.strokeRect(Math.min(a.x, b.x) * S, Math.min(a.y, b.y) * S, Math.abs(b.x - a.x) * S, Math.abs(b.y - a.y) * S);
    }
    octx.setLineDash([]);
    if (doc.mmPerPt) {
      const label =
        tool === "line"
          ? `${Math.round(Math.hypot(b.x - a.x, b.y - a.y) * doc.mmPerPt)} mm`
          : `${Math.round(Math.abs(b.x - a.x) * doc.mmPerPt)} x ${Math.round(Math.abs(b.y - a.y) * doc.mmPerPt)} mm`;
      octx.fillStyle = "#1565c0";
      octx.fillText(label, b.x * S + 8, b.y * S - 8);
    }
  }
  for (const p of calibPts) {
    octx.fillStyle = "#1565c0";
    octx.beginPath();
    octx.arc(p.x * S, p.y * S, 4, 0, Math.PI * 2);
    octx.fill();
  }
}

// ---------------------------------------------------------------- export / print
function csvCell(v) {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
$("btn-csv").addEventListener("click", () => {
  const s = state.settings;
  const q = quote(state.panels, s, jointOpts());
  const rows = [
    ["Client", state.job.client],
    ["Job", state.job.name],
    ["Quote", state.job.quote],
    ["Date", state.job.date],
    [],
    ["Mark", "Qty", "Width mm", "Height mm", "Thickness mm", "Drawing m2", "Openings", "Linear lm (half of joints + any top/bottom)", "Area m2", "Joint $", "Area $", "Total $"],
    ...q.lines.map((l) => [l.mark, l.qty, l.width, l.height, l.thickness, l.area, l.openings, round(l.linearM), round(l.areaM2), round(l.linearCost), round(l.areaCost), round(l.total)]),
    [],
    ["Panels", q.panelCount],
    ["Joints", ...q.joints.filter((j) => j.include && j.length > 0).map((j) => `${j.a}-${j.b} ${Math.round(j.length)}mm`)],
    ["Joint count", q.jointCount],
    ["Total joint lm", round(q.jointLm)],
    ...(s.chargeTop || s.chargeBottom ? [[`Panel ${[s.chargeTop && "tops", s.chargeBottom && "bottoms"].filter(Boolean).join(" & ")} lm`, round(q.topBottomLm)]] : []),
    ["Total linear lm", round(q.totalLinearM)],
    ["Total area m2", round(q.totalAreaM2)],
    ["Linear rate $/lm", s.chargeLinear ? s.linearRate : "not charged"],
    ["Area rate $/m2", s.chargeArea ? s.areaRate : "not charged"],
    ["Subtotal ex GST", round(q.subtotal)],
    ["GST", round(q.gst)],
    ["Total", round(q.total)],
  ];
  const csv = rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = `${(state.job.quote || state.job.name || "panel-patch-quote").replace(/[^\w-]+/g, "_")}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
for (const id of ["btn-print", "btn-print-2"]) $(id).addEventListener("click", () => window.print());

let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => !$("viewer").hidden && renderPage(), 200);
});

// ---------------------------------------------------------------- boot
state.panels = state.panels.map((p) => ({ ...blankPanel(), ...p }));
onSettingsChanged();
renderTable();
// Nothing has changed yet - don't write the loaded state straight back.
clearTimeout(saveTimer);
saveTimer = null;

// Make unexpected failures visible instead of the page silently doing nothing.
window.addEventListener("error", (e) => setStatus(`Something went wrong: ${e.message}. Try refreshing the page.`, "error"));
window.addEventListener("unhandledrejection", (e) => {
  console.error(e.reason);
  setStatus(`Something went wrong: ${e.reason?.message || e.reason}. Try refreshing the page.`, "error");
});
