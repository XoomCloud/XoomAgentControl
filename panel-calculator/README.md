# Tilt Panel Patch Calculator

A static web app for quoting **concrete tilt-up panel patching**. Upload the PDF drawings and it
finds how many panels there are and their sizes, then prices the job by **linear metre of panel
joint**, **square metre of surface**, or **both**. You enter both rates.

## Features

- **PDF upload** (drag and drop). Upload a whole job at once, e.g. one shop drawing per panel.
  Files stay in the browser unless you use the AI read.
- **Three ways to get the panels:**
  1. **Quick read** (free, instant, runs on upload). Reads shop-drawing title blocks such as
     Tekla's (`TILT UP-P17`, `THICKNESS [mm]`, `LENGTH [mm]`, `HEIGHT [mm]`, `AREA [m²]`) exactly.
     Single-panel sheets without length/height fields (e.g. a `PANEL INFO.` box with
     `NETT AREA SQUARE METRES` and `PANEL THICKNESS`, mark `TP101`) are read too: the area and
     thickness from the box, the width from the horizontal dimension strings and the height from
     the vertical ones (or the top/bottom levels), keeping the pair whose W × H matches the nett area.
     For other drawings it reads the text in CAD-exported PDFs and finds panel marks
     (`P1`, `PNL-02`, `PANEL 3A`, `TP4`…) with their sizes, from schedule rows
     (`P1 6000 8400 200`) or labels (`6000 x 8400`, `6.4 x 9.25` m). It also picks up quantities
     (`2 OFF`, `QTY 3`) and openings (`RSD 4000x4500`, `PA DOOR 920x2100`). When the same mark shows
     up on several sheets it is kept once.
  2. **AI read** (Claude). Sends the PDF to Claude, which reads schedules, elevations, dimension
     strings and openings, and also works on scanned drawings. It needs your own Anthropic API
     key. The key goes only to `api.anthropic.com` and is stored only if you tick *Remember*.
     Rows it isn't sure about are highlighted.
  3. **Measure manually.** A drawing viewer where you set the scale (`1:100`) or calibrate from a
     known dimension, then drag a box over a panel to add it with the measured width × height.
- **Editable panel table**: mark, qty, width, height, thickness, openings (`1200x2100, 2@900x900`).
- **Pricing options**
  - Turn on per-lm and/or per-m² charging, each with its own rate.
  - Choose which edges count: top, bottom, both sides, opening edges.
  - One face or both faces, with or without deducting openings from the area.
  - Minimum job charge, and GST (10% by default).
- **Quote summary**: panel count, total lm, total m², cost breakdown, subtotal, GST and total.
  It can be printed or saved as a PDF quote, or exported to CSV.
- Saves automatically in the browser (rates are kept between jobs).

## How it calculates

**Linear metres = panel joints.** A joint is the vertical edge where two panels meet; it is
counted **once**, not once per panel. Tops and bottoms aren't charged unless you tick them (below).

- Joints are worked out from the panel marks in order (P17 meets P18, P18 meets P19…), one per
  neighbouring pair. A panel with qty 3 is three panels side by side.
- Joint length = the shorter of the two panel heights (the height they share). It can be edited.
- In the **Panel joints** section you can untick a joint that isn't there (a gap, a column, the
  end of a wall), add joints by hand, or tick *the last panel meets the first* for panels that go
  all the way round a building.
- In the panel table each panel shows half of each joint it's part of, so the rows add up to the total.
- Optional, off by default: **also charge top edges** and/or **bottom edges**. These add each
  panel's length (× qty) to the linear metres, for the odd job that needs it.

**Square metres** = the **area stated on the drawing** (Dwg m²) when there is one, otherwise
(W × H − openings if deducted) ÷ 1,000,000; then × faces × qty. The drawing's figure already
allows for steps, rebates and openings, so stepped panels are priced on their real area.

**Cost** = joint lm × linear rate (if on) + m² × area rate (if on), then the minimum charge and GST.

## Run locally

No build step. Serve the folder with any static server:

```bash
cd panel-calculator
npm start            # or: python3 -m http.server 5173
# open http://localhost:5173
npm test             # unit tests for the pricing maths and the PDF text parser
```

## Deploy

It's plain static files (`index.html`, `styles.css`, `js/`), so it can be hosted on Vercel, Netlify,
GitHub Pages or S3. On Vercel, create a project with **Root Directory** `panel-calculator` and no
framework preset or build command.

Third-party code loads from jsdelivr: `pdfjs-dist@5.7.284` (PDF rendering and text) and
`@anthropic-ai/sdk@0.137.0` (only loaded when the AI read is used).

## Limits

- Quick read depends on the drawing having real text and the usual mark/size layouts. Always check
  the table against the drawings.
- The AI read takes PDFs up to about 30 MB per request. Split large sets, or upload only the panel
  sheets.
- Measuring assumes one scale per page. Recalibrate when you move to a page drawn at a different scale.
