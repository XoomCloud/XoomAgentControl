import test from "node:test";
import assert from "node:assert/strict";
import { quote, measurePanel, parseOpenings, formatOpenings, buildJoints } from "../js/calc.js";
import { extractPanels, dimsFromText, extractSheetPanel, markFromFileName } from "../js/parser.js";

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

test("parseOpenings handles counts and separators", () => {
  assert.deepEqual(parseOpenings("1200x2100, 2@900x900"), [
    { count: 1, w: 1200, h: 2100 },
    { count: 2, w: 900, h: 900 },
  ]);
  assert.deepEqual(parseOpenings(""), []);
  assert.equal(formatOpenings(parseOpenings("2@900x900")), "2@900x900");
});

test("measurePanel: area with openings deducted, and both faces", () => {
  const m = measurePanel({ width: 6000, height: 8000, openings: "1000x2000" }, {});
  close(m.areaM2, 46); // 48 - 2
  close(measurePanel({ width: 6000, height: 8000, openings: "1000x2000" }, { faces: 2, deductOpenings: false }).areaM2, 96);
});

test("joints: each join between two panels counted once, length = shorter height", () => {
  const panels = [
    { id: "a", mark: "P17", qty: 1, height: 4830 },
    { id: "c", mark: "P19", qty: 1, height: 4760 },
    { id: "b", mark: "P18", qty: 1, height: 4760 },
  ];
  const j = buildJoints(panels);
  assert.deepEqual(j.map((x) => `${x.a}|${x.b}`), ["P17|P18", "P18|P19"]); // mark order, not table order
  assert.deepEqual(j.map((x) => x.length), [4760, 4760]);
  // 3 panels in a closed loop -> 3 joints
  assert.equal(buildJoints(panels, { closedLoop: true }).length, 3);
  // P2 sorts before P10
  assert.deepEqual(buildJoints([{ id: 1, mark: "P10", qty: 1, height: 1 }, { id: 2, mark: "P2", qty: 1, height: 1 }]).map((x) => x.a), ["P2"]);
});

test("joints: qty, unticked joints, edited lengths and added joints", () => {
  const panels = [
    { id: "a", mark: "P1", qty: 3, height: 5000 },
    { id: "b", mark: "P2", qty: 1, height: 6000 },
  ];
  const j = buildJoints(panels);
  // P1 x3 then P2 -> P1#1|P1#2, P1#2|P1#3, P1#3|P2
  assert.equal(j.length, 3);
  const q = quote(panels, { linearRate: 10, chargeArea: false, gst: false }, {
    overrides: { "P1 #1|P1 #2": { include: false }, "P1 #3|P2": { length: 5500 } },
    extra: [{ id: "x", a: "P2", b: "P1", length: 2000 }],
  });
  assert.equal(q.jointCount, 3);
  close(q.totalLinearM, 5 + 5.5 + 2);
  close(q.linearCost, 125);
  // per-panel half shares add up to the total
  close(q.lines.reduce((n, l) => n + l.linearM, 0), q.totalLinearM);
});

test("quote: joints only, area only, both", () => {
  const panels = [
    { id: "a", mark: "P1", qty: 1, width: 5000, height: 4000 },
    { id: "b", mark: "P2", qty: 1, width: 5000, height: 4000 },
  ];
  // 1 joint of 4 m; area 2 x 20 = 40 m²
  const both = quote(panels, { linearRate: 10, areaRate: 5, gst: false });
  close(both.totalLinearM, 4);
  close(both.totalAreaM2, 40);
  close(both.linearCost, 40);
  close(both.areaCost, 200);
  close(both.total, 240);
  close(quote(panels, { chargeArea: false, linearRate: 10, areaRate: 5, gst: false }).total, 40);
  close(quote(panels, { chargeLinear: false, linearRate: 10, areaRate: 5, gst: false }).total, 200);
  // a single panel has no joints
  close(quote([panels[0]], { linearRate: 10, chargeArea: false, gst: false }).total, 0);
});

test("quote: GST and minimum charge", () => {
  const panels = [{ qty: 1, width: 1000, height: 1000 }];
  const q = quote(panels, { linearRate: 1, areaRate: 1, minimumCharge: 500, gst: true, gstRate: 10 });
  assert.equal(q.minimumApplied, true);
  close(q.subtotal, 500);
  close(q.gst, 50);
  close(q.total, 550);
});

test("dimsFromText reads pairs, metres and schedule columns", () => {
  assert.deepEqual(dimsFromText(" 6000 x 8400 THK 200"), { width: 6000, height: 8400, thickness: 200 });
  assert.equal(dimsFromText(" 6.4 x 9.25").width, 6400);
  assert.deepEqual(dimsFromText(" 7,200 9,100 175"), { width: 7200, height: 9100, thickness: 175 });
  assert.equal(dimsFromText(" GRID A"), null);
  // opening callouts must not be read as the panel size
  assert.deepEqual(dimsFromText(" 7200 9000 200 RSD 4000x4500"), { width: 7200, height: 9000, thickness: 200 });
  assert.deepEqual(dimsFromText(" 4800 8400 175 PA DOOR 920x2100"), { width: 4800, height: 8400, thickness: 175 });
});

const item = (str, x, y) => ({ str, x, y });

test("extractPanels: schedule table + duplicate marks on elevations", () => {
  const pages = [
    {
      page: 1,
      items: [
        item("PANEL SCHEDULE", 50, 800),
        item("MARK", 50, 780), item("WIDTH", 120, 780), item("HEIGHT", 190, 780), item("THK", 260, 780),
        item("P1", 50, 760), item("6000", 120, 760), item("8400", 190, 760), item("200", 260, 760),
        item("P2", 50, 740), item("5400", 120, 740), item("8400", 190, 740), item("200", 260, 740), item("2 OFF", 330, 740),
        item("P3", 50, 720), item("7200", 120, 720), item("9000", 190, 720), item("200", 260, 720), item("RSD 4000x4500", 330, 720),
      ],
    },
    { page: 2, items: [item("P1", 100, 500), item("P2", 300, 500), item("P-03", 500, 500)] },
  ];
  const { panels } = extractPanels(pages);
  assert.deepEqual(panels.map((p) => p.mark), ["P1", "P2", "P3"]);
  const [p1, p2, p3] = panels;
  assert.equal(p1.width, 6000);
  assert.equal(p1.height, 8400);
  assert.equal(p1.thickness, 200);
  assert.equal(p2.qty, 2);
  assert.equal(p3.width, 7200);
  assert.equal(p3.height, 9000);
  assert.deepEqual(p3.openings, [{ w: 4000, h: 4500, count: 1 }]);
});

test("extractPanels: elevation label with size on next line", () => {
  const pages = [{ page: 1, items: [item("PNL 12", 100, 400), item("6000 x 8400", 100, 388)] }];
  const { panels } = extractPanels(pages);
  assert.equal(panels.length, 1);
  assert.equal(panels[0].mark, "P12");
  assert.equal(panels[0].width, 6000);
});

test("extractPanels: Tekla shop-drawing title block (one panel per sheet)", () => {
  // Mirrors the layout of a Tekla tilt-up sheet: title block on the right,
  // dimension strings and hardware codes elsewhere on the same baselines.
  const page = (file, mark, t, l, h, area) => ({
    page: 1,
    file,
    items: [
      item(`TILT UP-${mark}`, 1000, 800),
      item("THICKNESS [mm]", 1000, 785), item(String(t), 1150, 785),
      item("3947", 300, 770), item("LENGTH [mm]", 1000, 770), item(String(l), 1150, 770),
      item("HEIGHT [mm]", 1000, 755), item(String(h), 1150, 755),
      item("WEIGHT [t]", 1000, 740), item("6.89", 1150, 740),
      item("AREA [m²]", 1000, 725), item(String(area), 1150, 725),
      item("FE20095 - NS", 1000, 600), item("5", 1150, 600),
      item("190", 200, 650), item("3436", 300, 650), item("150", 400, 650), item("171 FE20095", 450, 650),
      item("Drawing No.", 1000, 100), item(mark, 1000, 88),
    ],
  });
  const { panels } = extractPanels([page("P17_Rev_0.pdf", "P17", 150, 3947, 4830, 18.84), page("P21_Rev_0.pdf", "P21", 150, 1121, 4760, 5.34)]);
  assert.deepEqual(panels.map((p) => p.mark), ["P17", "P21"]);
  assert.equal(panels[0].width, 3947);
  assert.equal(panels[0].height, 4830);
  assert.equal(panels[0].thickness, 150);
  assert.equal(panels[0].area, 18.84);
  assert.equal(panels[0].file, "P17_Rev_0.pdf");
  assert.equal(panels[1].area, 5.34);
});

test("drawing area overrides W x H for m² pricing", () => {
  const p17 = { qty: 1, width: 3947, height: 4830, area: 18.84 };
  const m = measurePanel(p17, {});
  close(m.areaM2, 18.84);
  assert.equal(m.areaFromDrawing, true);
  close(measurePanel(p17, { faces: 2 }).areaM2, 37.68);
  // switched off -> back to W x H
  close(measurePanel(p17, { useDrawingArea: false }).areaM2, 3.947 * 4.83);
});

test("optional top/bottom edges add each panel's length on top of the joints", () => {
  const panels = [
    { id: "a", mark: "P1", qty: 1, width: 5000, height: 4000 },
    { id: "b", mark: "P2", qty: 2, width: 3000, height: 4000 },
  ];
  const base = { linearRate: 10, chargeArea: false, gst: false };
  // joints: P1|P2#1, P2#1|P2#2 = 2 x 4 m
  const off = quote(panels, base);
  close(off.totalLinearM, 8);
  close(off.topBottomLm, 0);
  const top = quote(panels, { ...base, chargeTop: true });
  close(top.topBottomLm, 5 + 3 * 2);
  close(top.totalLinearM, 8 + 11);
  close(top.linearCost, 190);
  const both = quote(panels, { ...base, chargeTop: true, chargeBottom: true });
  close(both.totalLinearM, 8 + 22);
  close(both.lines.reduce((n, l) => n + l.linearM, 0), both.totalLinearM);
  // old saved settings from the per-edge version don't switch these on
  close(quote(panels, { ...base, edgeTop: true, edgeBottom: true }).totalLinearM, 8);
});

// Positioned item with text direction (0 = horizontal, 90 = vertical) and size.
const it2 = (str, x, y, angle = 0, size = 8) => ({ str, x, y, angle, size });

test("markFromFileName", () => {
  assert.equal(markFromFileName("TP101 - CONCRETE PANEL - Rev 0.PDF"), "TP101");
  assert.equal(markFromFileName("491ee9ac-P17_Rev_0.pdf"), "P17");
  assert.equal(markFromFileName("Panel 12A.pdf"), "P12A");
  assert.equal(markFromFileName("site plan.pdf"), null);
});

test("single-panel sheet: info box + dimension strings, size checked against nett area", () => {
  const items = [
    it2("TP101", 380, 600),
    it2("+45550", 600, 640), it2("+38220", 700, 140),
    it2("300", 440, 110), it2("2193", 550, 110), it2("2193", 700, 110), it2("2193", 870, 110), it2("300", 990, 110),
    it2("7180", 720, 90),
    it2("7330", 260, 400, 90), it2("3064", 350, 300, 90), it2("160", 335, 420, 90),
    it2("10261", 590, 480, 45), it2("2260", 500, 450), it2("160", 610, 450),
    it2("PANEL INFO.", 1580, 780, 0, 12),
    it2("PANEL", 1520, 560, 0, 6), it2("THICKNESS:", 1520, 552, 0, 6), it2("150 mm", 1600, 554, 0, 10),
    it2("NETT AREA", 1520, 530, 0, 6), it2("SQUARE METRES:", 1520, 522, 0, 6), it2("52.61", 1600, 524, 0, 10),
    it2("VOLUME", 1520, 500, 0, 6), it2("CUBIC METRES:", 1520, 492, 0, 6), it2("7.89", 1600, 494, 0, 10),
    it2("CONC. WEIGHT", 1520, 470, 0, 6), it2("MASS TONNES:", 1520, 462, 0, 6), it2("18937.37", 1600, 464, 0, 10),
    it2("REFER TO MP2", 1300, 80),
  ];
  const p = extractSheetPanel(items, "TP101 - CONCRETE PANEL - Rev 0.PDF");
  assert.equal(p.mark, "TP101");
  assert.equal(p.area, 52.61);
  assert.equal(p.thickness, 150);
  assert.equal(p.width, 7180);
  assert.equal(p.height, 7330);
  assert.equal(p.checked, true);

  // via extractPanels too
  const { panels } = extractPanels([{ page: 1, file: "TP101 - CONCRETE PANEL - Rev 0.PDF", items }]);
  assert.deepEqual(panels.map((x) => [x.mark, x.width, x.height, x.area]), [["TP101", 7180, 7330, 52.61]]);
});

test("single-panel sheet: area found but no usable dimensions -> flagged low, area kept", () => {
  const items = [it2("TP7", 100, 500), it2("NETT AREA", 900, 300, 0, 6), it2("SQUARE METRES:", 900, 292, 0, 6), it2("12.40", 980, 294, 0, 10)];
  const p = extractSheetPanel(items, "TP7.pdf");
  assert.equal(p.area, 12.4);
  assert.equal(p.width, null);
  assert.equal(p.confidence, "low");
});

test("single-panel reader ignores layout sheets that name many panels", () => {
  const items = [it2("AREA", 10, 10), it2("12.5", 40, 10), ...["P1", "P2", "P3", "P4", "P5"].map((m, i) => it2(m, 100 * i, 300))];
  assert.equal(extractSheetPanel(items, "layout.pdf"), null);
});
