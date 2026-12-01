// Pure pricing maths for concrete tilt-panel patching.
// All panel dimensions are in millimetres; results are in metres / m².

/** Parse an openings string such as "1200x2100, 2@900x900" into [{w,h,count}]. */
export function parseOpenings(text) {
  if (!text) return [];
  return String(text)
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const m = s.match(/^(?:(\d+)\s*@\s*)?(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)$/i);
      if (!m) return null;
      return { count: m[1] ? Number(m[1]) : 1, w: Number(m[2]), h: Number(m[3]) };
    })
    .filter((o) => o && o.w > 0 && o.h > 0 && o.count > 0);
}

/** Format openings back into the editable string form. */
export function formatOpenings(openings) {
  return (openings || [])
    .map((o) => `${o.count > 1 ? `${o.count}@` : ""}${round(o.w, 0)}x${round(o.h, 0)}`)
    .join(", ");
}

export const DEFAULT_SETTINGS = {
  chargeLinear: true,
  chargeArea: true,
  linearRate: 0, // $ per linear metre of panel joint
  areaRate: 0, // $ per m² of surface
  closedLoop: false, // last panel also meets the first (panels go all the way round)
  chargeTop: false, // optional: also charge each panel's top edge (its length)
  chargeBottom: false, // optional: also charge each panel's bottom edge (its length)
  faces: 1, // 1 = one face patched, 2 = both faces
  deductOpenings: true,
  useDrawingArea: true, // prefer the m² stated on the drawing when present
  minimumCharge: 0,
  gst: true,
  gstRate: 10,
};

/** Natural sort for panel marks: P2 before P10. */
export const markCompare = (a, b) => String(a).localeCompare(String(b), "en", { numeric: true, sensitivity: "base" });

/**
 * Panels in wall order, one entry per physical panel (qty 3 -> three entries).
 * Order is by panel mark, which normally runs along the wall (P17, P18, P19…).
 */
export function panelSequence(panels) {
  const out = [];
  [...panels]
    .filter((p) => String(p.mark ?? "").trim() || Number(p.height) > 0)
    .sort((a, b) => markCompare(a.mark, b.mark))
    .forEach((p) => {
      const qty = Math.max(0, Math.round(Number(p.qty) || 0));
      for (let i = 1; i <= qty; i++) {
        out.push({ id: p.id, mark: String(p.mark || "?"), label: qty > 1 ? `${p.mark || "?"} #${i}` : String(p.mark || "?"), height: Number(p.height) || 0 });
      }
    });
  return out;
}

const sharedHeight = (ha, hb) => (ha > 0 && hb > 0 ? Math.min(ha, hb) : Math.max(ha || 0, hb || 0));

/**
 * The vertical joints between neighbouring panels. Each joint is where two
 * panels meet, so it is counted once (not once per panel). Its length is the
 * height the two panels share - the shorter of the two.
 *
 * @param {object} opts
 * @param {boolean} [opts.closedLoop]  last panel also meets the first
 * @param {Record<string,{include?:boolean,length?:number}>} [opts.overrides]  per-joint edits, keyed by joint key
 * @param {{id:string,a:string,b:string,length?:number}[]} [opts.extra]  joints added by hand (by panel mark)
 */
export function buildJoints(panels, { closedLoop = false, overrides = {}, extra = [] } = {}) {
  const seq = panelSequence(panels);
  const joints = [];
  const pair = (A, B, key, manual = null) => {
    const defaultLength = sharedHeight(A.height, B.height);
    const o = overrides[key] || {};
    const len = manual?.length > 0 ? Number(manual.length) : o.length > 0 ? Number(o.length) : defaultLength;
    joints.push({
      key,
      a: A.label,
      b: B.label,
      aId: A.id,
      bId: B.id,
      defaultLength,
      length: len,
      edited: !manual && o.length > 0,
      include: o.include !== false,
      manual: !!manual,
      manualId: manual?.id ?? null,
    });
  };
  for (let i = 0; i + 1 < seq.length; i++) pair(seq[i], seq[i + 1], `${seq[i].label}|${seq[i + 1].label}`);
  if (closedLoop && seq.length > 2) {
    const A = seq[seq.length - 1];
    const B = seq[0];
    pair(A, B, `${A.label}|${B.label}`);
  }
  for (const x of extra) {
    const A = seq.find((p) => p.mark === x.a) || { id: null, label: x.a, height: 0 };
    const B = seq.find((p) => p.mark === x.b) || { id: null, label: x.b, height: 0 };
    pair(A, B, `manual:${x.id}`, x);
  }
  return joints;
}

/** Measurements for a single panel (one unit, not multiplied by qty). */
export function measurePanel(panel, settings) {
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const W = Number(panel.width) || 0;
  const H = Number(panel.height) || 0;
  const openings = Array.isArray(panel.openings) ? panel.openings : parseOpenings(panel.openings);

  let openingAreaMm2 = 0;
  for (const o of openings) openingAreaMm2 += o.w * o.h * o.count;

  const grossAreaMm2 = W * H;
  // An area taken off the drawing (e.g. a Tekla title block "AREA [m²]") is the
  // panel's real face area - it already allows for steps, rebates and openings -
  // so it is used as-is instead of W x H minus openings.
  const drawingArea = Number(panel.area);
  const useDrawingArea = s.useDrawingArea !== false && drawingArea > 0;
  const netAreaMm2 = useDrawingArea
    ? drawingArea * 1e6
    : Math.max(0, grossAreaMm2 - (s.deductOpenings ? openingAreaMm2 : 0));
  const faces = Number(s.faces) === 2 ? 2 : 1;

  return {
    areaM2: (netAreaMm2 * faces) / 1e6,
    grossAreaM2: grossAreaMm2 / 1e6,
    areaFromDrawing: useDrawingArea,
    openingCount: openings.reduce((n, o) => n + o.count, 0),
  };
}

/**
 * Full job quote. Linear metres are the panel joints (each counted once); for
 * the per-panel breakdown every panel carries half of each joint it is part of,
 * so the panel lines add up to the job total.
 */
export function quote(panels, settings, jointOpts = {}) {
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const linearRate = Number(s.linearRate) || 0;
  const areaRate = Number(s.areaRate) || 0;

  const joints = buildJoints(panels, { closedLoop: !!s.closedLoop, ...jointOpts });
  const included = joints.filter((j) => j.include && j.length > 0);
  const shareMm = new Map();
  for (const j of included) {
    for (const id of [j.aId, j.bId]) if (id != null) shareMm.set(id, (shareMm.get(id) || 0) + j.length / 2);
  }
  const jointLm = included.reduce((n, j) => n + j.length, 0) / 1000;

  const edgesPerPanel = (s.chargeTop ? 1 : 0) + (s.chargeBottom ? 1 : 0);
  let topBottomLm = 0;

  const lines = panels.map((p) => {
    const qty = Math.max(0, Math.round(Number(p.qty) || 0));
    const m = measurePanel(p, s);
    const jointM = (shareMm.get(p.id) || 0) / 1000;
    const topBottomM = (edgesPerPanel * (Number(p.width) || 0) * qty) / 1000;
    topBottomLm += topBottomM;
    const linearM = jointM + topBottomM;
    const areaM2 = m.areaM2 * qty;
    const linearCost = s.chargeLinear ? linearM * linearRate : 0;
    const areaCost = s.chargeArea ? areaM2 * areaRate : 0;
    return {
      ...p,
      qty,
      unitAreaM2: m.areaM2,
      areaFromDrawing: m.areaFromDrawing,
      jointM,
      topBottomM,
      linearM,
      areaM2,
      linearCost,
      areaCost,
      total: linearCost + areaCost,
    };
  });

  const panelCount = lines.reduce((n, l) => n + l.qty, 0);
  // Joints to a panel that's no longer in the table still count in the total.
  const totalLinearM = jointLm + topBottomLm;
  const totalAreaM2 = lines.reduce((n, l) => n + l.areaM2, 0);
  const linearCost = s.chargeLinear ? totalLinearM * linearRate : 0;
  const areaCost = lines.reduce((n, l) => n + l.areaCost, 0);
  const work = linearCost + areaCost;
  const minimum = Number(s.minimumCharge) || 0;
  const minimumApplied = panelCount > 0 && minimum > work;
  const subtotal = minimumApplied ? minimum : work;
  const gst = s.gst ? subtotal * ((Number(s.gstRate) || 0) / 100) : 0;

  return {
    lines,
    joints,
    jointCount: included.length,
    jointLm,
    topBottomLm,
    panelCount,
    totalLinearM,
    totalAreaM2,
    linearCost,
    areaCost,
    minimumApplied,
    subtotal,
    gst,
    total: subtotal + gst,
  };
}

export function round(n, dp = 2) {
  const f = 10 ** dp;
  return Math.round((Number(n) || 0) * f) / f;
}
