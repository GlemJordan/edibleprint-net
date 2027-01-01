// Single source of truth for physical paper size. The editor's canvas
// aspect ratio, the 300 DPI hi-res export raster, the server-side
// print-ready PDF, and the print-preview modal all derive their page/sheet
// dimensions from this file, so they can't silently diverge from each other
// (or from what actually prints).
//
// Every catalog shape prints on A4 (210mm x 297mm) — icing sheets and wafer
// paper alike. (Wafer paper was previously treated as US Letter / 8.5"x11"
// here; that was wrong — it's the same A4 stock as everything else — and
// has been corrected.)

const MM_PER_IN = 25.4;
const PT_PER_IN = 72;

const A4_IN = { w: 210 / MM_PER_IN, h: 297 / MM_PER_IN };

// bwsheet's largest printed side, in inches: the customer picks a circle or a
// rectangle that fits inside a 6.5" square, centered on its icing sheet.
// Previously hand-copied as the literal 6.5 / (6.5/8) in three separate render
// paths (the inline editor's shadow, the shared preview renderer, and the
// hi-res export) — one named constant now, imported everywhere it's needed.
export const BWSHEET_DESIGN_IN = 6.5;
export const BWSHEET_MIN_IN = 1;
export const BW_SHAPE_KINDS = ['circle', 'rectangle'];

// What the editor starts a B&W design on, and the plain 6.5" square every B&W
// order was before the customer could choose (still what a stored order with no
// shape of its own means, and what the "6.5 x 6.5 Square" product page opens).
export const BW_DEFAULT_SHAPE = { kind: 'circle', w: 6, h: 6 };
export const BW_SQUARE_SHAPE = { kind: 'rectangle', w: BWSHEET_DESIGN_IN, h: BWSHEET_DESIGN_IN };

// A B&W side in inches, kept inside the limits; anything that isn't a positive
// number means the full 6.5".
function bwSide(v) {
  const n = parseFloat(v);
  return n > 0 ? Math.min(BWSHEET_DESIGN_IN, Math.max(BWSHEET_MIN_IN, n)) : BWSHEET_DESIGN_IN;
}

// Any { kind, w, h } (numbers or strings) → a printable B&W shape. A circle's
// height is always its width.
export function normalizeBwShape(shape) {
  if (!shape) return BW_DEFAULT_SHAPE;
  const kind = shape.kind === 'circle' ? 'circle' : 'rectangle';
  const w = bwSide(shape.w);
  return { kind, w, h: kind === 'circle' ? w : bwSide(shape.h) };
}

// The size label a B&W design is ordered with: 6" B&W Circle,
// 6.5"×6.5" B&W Square, 5"×3" B&W Rectangle. Orders only store this label (see
// parseDesignSizeForPdf() in lib/generate-pdf.js), so parseBwSizeLabel() reads
// the shape back from it; the two live together so they can't disagree.
export function bwSizeLabel(shape) {
  const { kind, w, h } = normalizeBwShape(shape);
  if (kind === 'circle') return `${w}" B&W Circle`;
  return `${w}"×${h}" B&W ${w === h ? 'Square' : 'Rectangle'}`;
}

// null for any text bwSizeLabel() didn't write, or a size outside the limits.
export function parseBwSizeLabel(label) {
  const m = /^(\d+(?:\.\d+)?)"(?:×(\d+(?:\.\d+)?)")? B&W (Circle|Square|Rectangle)$/.exec(String(label || ''));
  if (!m || (m[3] === 'Circle') !== (m[2] === undefined)) return null;
  const kind = m[3] === 'Circle' ? 'circle' : 'rectangle';
  const w = Number(m[1]);
  const h = kind === 'circle' ? w : Number(m[2]);
  const fits = (v) => v >= BWSHEET_MIN_IN && v <= BWSHEET_DESIGN_IN;
  return fits(w) && fits(h) ? { kind, w, h } : null;
}

// Minimum breathing room around an individually-sized design (circular/
// heart/square/custom) centered on its icing sheet, so a design that's
// nearly sheet-sized never touches the physical edge.
const DESIGN_MARGIN_IN = 0.25;

// What this business's printer can actually print on an A4 icing sheet:
// it grips the sheet's top edge (needs 15mm clear) and prints past its
// usable area in the last 13mm at the bottom. Every design, whatever its
// shape, has to stay inside this band — fullsheet's own margins below are
// built from it, and computeSheetPlacement() keeps individually-sized
// designs (circular/heart/square/custom) inside it too.
const PRINTER_SAFE_MM = { top: 15, bottom: 13 };

// Largest Custom size the editor accepts, in inches. 10.5" tall is the
// tallest that still clears PRINTER_SAFE_MM when centered on A4 (297mm -
// 15mm - 13mm = 269mm ≈ 10.59"). Read by app/page.js for the inputs and the
// "Max size" note, so the limit shown can't drift from the one enforced.
export const CUSTOM_MAX_IN = { w: 8, h: 10.5 };

// Print margins for whole-sheet shapes, in millimeters — { top, right,
// bottom, left }. Both print on A4 and both shipped full-bleed (0mm every
// side) at first, coming back from print with the design almost touching
// the top edge. Top needs more room than the other three sides —
// icing-sheet/wafer-paper printers commonly have a larger non-printable
// zone at the paper's leading edge (the top, given feed direction) than at
// the sides or trailing edge. bwsheet/multicircle are untouched (stay
// full-bleed) — add an entry here if one of them ever needs the same
// treatment; every consumer (hi-res PDF + print-preview) reads this one
// place, so there's nowhere else a margin value could get out of sync.
//
// fullsheet's bottom is 13mm, not 1mm like waferletter. Originally raised to
// clear dark roller-slip banding this business's Canon printer left in the
// last ~2-2.5cm of the sheet — since resolved by switching to matte photo
// paper, not a margin change, which brought it down to 8mm. Raised again by
// 5mm (8 -> 13mm, Sept 2026) because a design reaching the bottom of the
// 8mm box still printed past the printer's usable area at the trailing
// edge. Deliberately separate objects
// (previously one shared WHOLE_SHEET_MARGIN_MM, by design, so the two could
// never drift apart) — this is fullsheet-specific stock/printer behavior,
// so waferletter keeps the original 1mm bottom.
//
// fullsheet's left/right are pinned to the exact side margin it already
// had before this fix (560/99mm ≈ 5.657mm, the side margin the OLD
// uniform-scale-to-A4-aspect formula produced at top=15/bottom=1) — raising
// bottom to clear the printer artifact must not also silently widen the
// sides. To hold that while still avoiding crop/distortion, fullsheet uses
// 'box' fitMode below: the design area becomes EXACTLY the box these four
// margins carve out of the sheet (no forced A4 aspect ratio), and the
// client editor's own working canvas for fullsheet is sized to that exact
// same box (see designAreaInForShape() below, read by app/page.js's
// computeCanvasSize()/printW/printH) — so the source raster already has the
// box's proportions and placing it full-size onto the PDF page needs no
// scaling that would distort it. waferletter has no fitMode (defaults to
// the original scale-to-fit-A4-aspect behavior below) and is completely
// unaffected — different object, different formula branch, untouched
// config values.
const FULLSHEET_SIDE_MARGIN_MM = 560 / 99; // ≈ 5.657mm — see comment above
const FULLSHEET_MARGIN_MM = { top: PRINTER_SAFE_MM.top, right: FULLSHEET_SIDE_MARGIN_MM, bottom: PRINTER_SAFE_MM.bottom, left: FULLSHEET_SIDE_MARGIN_MM, fitMode: 'box' };
const WAFERLETTER_MARGIN_MM = { top: 15, right: 1, bottom: 1, left: 1 };
const SHEET_MARGIN_MM = {
  fullsheet: FULLSHEET_MARGIN_MM,
  waferletter: WAFERLETTER_MARGIN_MM,
};
function marginInForShape(shape) {
  const m = SHEET_MARGIN_MM[shape];
  if (!m) return null;
  return {
    top: m.top / MM_PER_IN, right: m.right / MM_PER_IN,
    bottom: m.bottom / MM_PER_IN, left: m.left / MM_PER_IN,
    fitMode: m.fitMode,
  };
}

// The exact box a 'box'-fitMode shape's design needs to fill — in inches,
// same units as sheetSizeInForShape(). Read by app/page.js so the client
// editor's own working canvas (and its 300 DPI hi-res export) is shaped
// like this box from the start, instead of the full untrimmed sheet — see
// the fullsheet margin comment above for why that's required to avoid
// distortion. Returns null for a shape with no margin, or one using the
// default scale-to-fit-A4-aspect behavior (there the working canvas
// legitimately IS the full sheet shape — computeSheetPlacement() scales
// that down uniformly afterward).
export function designAreaInForShape(shape) {
  const margin = marginInForShape(shape);
  if (!margin || margin.fitMode !== 'box') return null;
  const sheet = sheetSizeInForShape(shape);
  return { w: sheet.w - margin.left - margin.right, h: sheet.h - margin.top - margin.bottom };
}

// Whether computeSheetPlacement() reserves a print margin for this
// whole-sheet shape (true for fullsheet and waferletter today). The
// print-preview modal (app/page.js) needs this to decide whether to render
// the shape through the margin-aware placement path or the legacy
// full-bleed path — so the preview can't fall out of sync with what
// computeSheetPlacement() actually returns for the PDF.
export function hasSheetMargin(shape) {
  return SHEET_MARGIN_MM[shape] != null;
}

// Multi-circle sheet grid math — moved here (from app/page.js, its only
// former home) so the server-side PDF generator can lay out the same grid
// of circles as the client preview does, for the cut-guide feature. Every
// consumer (inline editor, print-preview modal, hi-res export, and now the
// print-ready PDF) calls this one function/pair, so the grid can't
// silently diverge between what a customer sees and what prints.
export const MC_MARGIN = 0.25; // inches on each side
export const MC_GAP    = 0.15; // inches between circles
export function getCircleGrid(sheetW, sheetH, circleSize) {
  const usableW = sheetW - 2 * MC_MARGIN;
  const usableH = sheetH - 2 * MC_MARGIN;
  const step = circleSize + MC_GAP;
  const cols = Math.floor((usableW + MC_GAP) / step);
  const rows = Math.floor((usableH + MC_GAP) / step);
  return { cols, rows, count: cols * rows };
}

// cw/ch are the destination's own width/height, in whatever unit the caller
// is working in (px for a canvas, inches for the PDF's inch-based cut-guide
// placement) — every value returned below is in that same unit, since it's
// all just ratios of cw/ch and sizeObj's own inch measurements.
export function computeMultiCircleLayout(cw, ch, isMultiCircle, sizeObj) {
  if (!isMultiCircle) return { circlePx: cw, mcCols: 1, mcRows: 1, mcGapPx: 0, mcStepPx: cw, mcOffsetX: 0, mcOffsetY: 0 };
  const circleSize = sizeObj.circleSize || 2;
  const mcGapInches = sizeObj.gap ?? MC_GAP;
  const previewPPI = cw / (sizeObj.w || A4_IN.w);
  const circlePx = Math.round(circleSize * previewPPI);
  const { cols: mcCols, rows: mcRows } = (sizeObj.cols && sizeObj.rows)
    ? { cols: sizeObj.cols, rows: sizeObj.rows }
    : getCircleGrid(sizeObj.w || A4_IN.w, sizeObj.h || A4_IN.h, circleSize);
  const mcGapPx = mcGapInches * previewPPI;
  const mcStepPx = circlePx + mcGapPx;
  const mcTotalW = mcCols * circlePx + Math.max(0, mcCols - 1) * mcGapPx;
  const mcTotalH = mcRows * circlePx + Math.max(0, mcRows - 1) * mcGapPx;
  const mcOffsetX = (cw - mcTotalW) / 2;
  const mcOffsetY = (ch - mcTotalH) / 2;
  return { circlePx, mcCols, mcRows, mcGapPx, mcStepPx, mcOffsetX, mcOffsetY };
}

// Every catalog shape prints on the same A4 stock — see the file header.
// Kept as a "for shape" function (rather than a bare constant export) so
// callers keep reading intent at the call site (sheetSizeInForShape('fullsheet')
// / sheetSizeInForShape('waferletter')), and so a future format that's
// genuinely a different physical size has one obvious place to branch.
export function sheetSizeInForShape(shape) {
  return A4_IN;
}

export function pageSizePtForShape(shape) {
  const { w, h } = sheetSizeInForShape(shape);
  return { w: w * PT_PER_IN, h: h * PT_PER_IN };
}

// A "whole sheet" shape's hi-res raster is composited full-bleed (its
// background fill already reaches every edge) — fullsheet/multicircle/
// waferletter fill the entire sheet; bwsheet is a centered circle or
// rectangle within it. circular/heart/square/custom are individual items with sheet margin
// around them instead.
export function isWholeSheetShape(shape) {
  return shape === 'fullsheet' || shape === 'bwsheet' || shape === 'multicircle' || shape === 'waferletter';
}

// Human-readable sheet format for whole-sheet shapes — these print a fixed
// sheet, not a per-item size, so labeling them with a "size" built from
// sheetSizeInForShape()'s raw sheet width (e.g. 8.267716535433072") is
// meaningless. Every caller that labels a whole-sheet PDF (print-ready
// footer, download-PDF checkout line item) reads this one function instead
// of inlining its own guess, so they can't independently repeat that bug.
// Always 'A4' now — every catalog shape prints on the same A4 stock (see
// the file header); kept as a function, not a bare constant, for the same
// reason as sheetSizeInForShape() above.
export function sheetFormatLabel(shape) {
  return 'A4';
}

// The same, plus the figure and its size for a B&W design that has one:
// 6" Circle · A4. Used wherever a server-made file or receipt names a
// whole-sheet print; customW/customH/customShapeKind are only read for bwsheet.
export function wholeSheetLabel(shape, customShapeKind, customW, customH) {
  const format = sheetFormatLabel(shape);
  if (shape !== 'bwsheet' || !(parseFloat(customW) > 0)) return format;
  return `${bwSizeLabel({ kind: customShapeKind, w: customW, h: customH }).replace(' B&W', '')} · ${format}`;
}

// Friendly display name for each catalog shape. The print-ready PDF
// footer and the download-PDF checkout line item previously interpolated
// the raw shape id (shape.toUpperCase() / shape) directly — which for
// 'circular' prints the literal word "circular", identical to the
// Spanish word for the same shape and inconsistent with the "Round"
// terminology used everywhere else on the site (app/page.js's own
// SHAPE_LABEL). Every caller that needs a shape's display name reads this
// one map instead of inlining the shape id.
const SHAPE_DISPLAY_LABEL = {
  circular: 'Round', heart: 'Heart', square: 'Square', multicircle: 'Cookie Sheet',
  fullsheet: 'Full Sheet', bwsheet: 'B&W Sheet', waferletter: 'Wafer Paper', custom: 'Custom',
};
export function shapeDisplayLabel(shape) {
  return SHAPE_DISPLAY_LABEL[shape] || shape;
}

// Display name for each Custom sub-shape (the figure a customer picks
// within shape === 'custom' — rectangle/circle/oval/triangle/hexagon).
// Used by the Custom shape picker (app/page.js) and by every place that
// labels a Custom design server-side (print-ready PDF footer/email,
// download-PDF checkout's Stripe line item) so they can't disagree on
// what to call a given sub-shape.
const CUSTOM_SHAPE_LABEL = {
  rectangle: 'Rectangle', circle: 'Circle', oval: 'Oval', triangle: 'Triangle', hexagon: 'Hexagon',
};
export function customShapeLabel(kind) {
  return CUSTOM_SHAPE_LABEL[kind] || '';
}

/**
 * Where a design sits on its printed sheet, in inches, relative to the
 * sheet's top-left corner (canvas/screen convention — callers drawing into
 * a bottom-left-origin space, like a PDF page, flip Y themselves). This is
 * the ONE function both the hi-res PDF generator (lib/generate-pdf.js) and
 * the print-preview modal (app/page.js) call to find the design's position
 * — so they can't compute two different answers for where the same design
 * lands on the page.
 *
 * @param {string} shape
 * @param {{w?: number}} sizeObj  circular/heart/square: sizeObj.w is the
 *   design's own side length in inches (these shapes are always square).
 * @param {number|string} [customW]  shape === 'custom' or 'bwsheet' only
 * @param {number|string} [customH]
 */
export function computeSheetPlacement(shape, sizeObj, customW, customH) {
  const sheet = sheetSizeInForShape(shape);

  if (isWholeSheetShape(shape)) {
    if (shape === 'bwsheet') {
      // No customW/customH (an order from before B&W had a shape choice)
      // means the full 6.5" square.
      const designW = bwSide(customW), designH = bwSide(customH);
      return {
        sheetW: sheet.w, sheetH: sheet.h,
        designW, designH,
        offsetX: (sheet.w - designW) / 2, offsetY: (sheet.h - designH) / 2,
        isFullBleed: false,
      };
    }

    const margin = marginInForShape(shape);
    if (margin) {
      const availW = sheet.w - margin.left - margin.right;
      const availH = sheet.h - margin.top - margin.bottom;
      let designW, designH;
      if (margin.fitMode === 'box') {
        // The design area IS the available box, exactly — no forced sheet
        // aspect ratio, no scale factor. Only correct because the source
        // raster for a 'box'-fitMode shape is captured at this exact same
        // proportion in the first place (see designAreaInForShape() above,
        // and its use in app/page.js) — placing it here at availW x availH
        // needs no scaling that would otherwise distort it.
        designW = availW;
        designH = availH;
      } else {
        // Scale the full-bleed composition down (uniformly — never distort,
        // never crop, same "always scale to fit" policy already used for
        // mismatched upload-flow files, see app/page.js's
        // getUploadTargetSizeIn comment) until it fits inside the margins.
        // This keeps the design at the sheet's own A4 aspect ratio, so the
        // actual left/right whitespace ends up as a side effect of whichever
        // axis is more constraining, not the literal margin.left/right
        // values — see marginInForShape() callers' docs for shapes that use
        // this branch (waferletter today).
        const scale = Math.min(availW / sheet.w, availH / sheet.h);
        designW = sheet.w * scale;
        designH = sheet.h * scale;
      }
      return {
        sheetW: sheet.w, sheetH: sheet.h,
        designW, designH,
        // Anchored to the required top margin exactly rather than centering
        // vertically — centering would let a tall/narrow scale factor starve
        // the top of its required clearance. Horizontal centering is always
        // safe since nothing needs asymmetric side clearance.
        offsetX: (sheet.w - designW) / 2,
        offsetY: margin.top,
        isFullBleed: false,
      };
    }

    return {
      sheetW: sheet.w, sheetH: sheet.h,
      designW: sheet.w, designH: sheet.h,
      offsetX: 0, offsetY: 0,
      isFullBleed: true,
    };
  }

  let designW, designH;
  if (shape === 'custom') {
    designW = parseFloat(customW) || 6;
    designH = parseFloat(customH) || 6;
  } else {
    // circular / heart / square — always square, side length is sizeObj.w
    const sz = parseFloat(sizeObj?.w) || 4;
    designW = sz;
    designH = sz;
  }

  // Vertically, the design must also stay inside the printer's safe band
  // (PRINTER_SAFE_MM) — the binding limit for a tall Custom design.
  const safeTop = PRINTER_SAFE_MM.top / MM_PER_IN;
  const safeBottom = PRINTER_SAFE_MM.bottom / MM_PER_IN;
  const maxW = sheet.w - DESIGN_MARGIN_IN * 2;
  const maxH = Math.min(sheet.h - DESIGN_MARGIN_IN * 2, sheet.h - safeTop - safeBottom);
  if (designW > maxW || designH > maxH) {
    const scale = Math.min(maxW / designW, maxH / designH);
    designW *= scale;
    designH *= scale;
  }

  // Centered on the sheet, as always — every catalog size and any Custom up
  // to CUSTOM_MAX_IN already clears the safe band that way, so their position
  // is unchanged. Only a taller design (an order placed before the 10.5"
  // limit) gets nudged to sit inside the band instead.
  const centeredY = (sheet.h - designH) / 2;
  const offsetY = Math.min(Math.max(centeredY, safeTop), sheet.h - safeBottom - designH);

  return {
    sheetW: sheet.w, sheetH: sheet.h,
    designW, designH,
    offsetX: (sheet.w - designW) / 2, offsetY,
    isFullBleed: false,
  };
}

/**
 * Where to draw a specific raster inside computeSheetPlacement()'s box, in
 * inches — the same shape as the placement itself ({ designW, designH,
 * offsetX, offsetY }).
 *
 * For every shape but the 'box'-fitMode ones (fullsheet) this is just the
 * placement, unchanged. For a 'box' shape the raster is normally captured at
 * the box's exact proportions (see designAreaInForShape()), so it fills the
 * box 1:1 as well. The one case it doesn't: an order created while the box
 * had different margins (e.g. fullsheet's bottom went 8mm -> 13mm), whose
 * stored raster still has the OLD box's proportions. Regenerating that
 * order's PDF (admin "with/without guide" download) must not stretch or
 * squash it into the new box — so a raster whose aspect ratio is off by more
 * than rounding is contain-fit instead: aspect preserved, anchored to the
 * box's top edge (the top margin is the one the printer strictly needs) and
 * centered horizontally, never extending past any margin.
 *
 * bwsheet is the other exception: its raster is the WHOLE A4 page with the
 * circle or rectangle already centered on it (see the hi-res export in
 * app/HomePage.js), while its placement box is that shape alone. That raster
 * has to cover the page — drawn into the box it prints shrunk and squashed.
 */
export function fitRasterInPlacement(shape, placement, rasterW, rasterH) {
  const unchanged = { designW: placement.designW, designH: placement.designH, offsetX: placement.offsetX, offsetY: placement.offsetY };
  if (shape === 'bwsheet' && rasterW > 0 && rasterH > 0) {
    const sheetRatio = placement.sheetW / placement.sheetH;
    const isWholePage = Math.abs(rasterW / rasterH / sheetRatio - 1) <= 0.005;
    return isWholePage
      ? { designW: placement.sheetW, designH: placement.sheetH, offsetX: 0, offsetY: 0 }
      : unchanged;
  }
  if (!designAreaInForShape(shape) || !(rasterW > 0) || !(rasterH > 0)) return unchanged;
  const boxRatio = placement.designW / placement.designH;
  const rasterRatio = rasterW / rasterH;
  if (Math.abs(rasterRatio / boxRatio - 1) <= 0.005) return unchanged;
  return containInPlacement(placement, rasterW, rasterH, 'top');
}

/**
 * Contain-fit content of any size (w x h, any unit — only the ratio
 * matters) inside a placement's box: aspect kept, never cropped, never past
 * the box. Horizontally centered; vertically 'top'-anchored or 'center'ed.
 * Returns { designW, designH, offsetX, offsetY } in the placement's inches.
 */
export function containInPlacement(placement, w, h, vAlign = 'center') {
  const scale = Math.min(placement.designW / w, placement.designH / h);
  const designW = w * scale;
  const designH = h * scale;
  return {
    designW, designH,
    offsetX: placement.offsetX + (placement.designW - designW) / 2,
    offsetY: placement.offsetY + (vAlign === 'top' ? 0 : (placement.designH - designH) / 2),
  };
}

// Customer-supplied print-ready files ("I already have my design") for
// these sheet types are printed scaled into the sheet's printable area
// (computeSheetPlacement()'s box — the printer's safe band) instead of
// edge-to-edge, so nothing lands where the printer can't print. Shared by
// the customer's preview (app/page.js) and the production PDF
// (lib/generate-pdf.js) so the two can't disagree.
export const UPLOAD_FIT_SHAPES = ['fullsheet'];

/**
 * Where a customer's uploaded file lands on the printed sheet, in inches
 * ({ designW, designH, offsetX, offsetY } plus sheetW/sheetH), for a
 * UPLOAD_FIT_SHAPES shape — centered inside the printable area.
 */
export function uploadPlacement(shape, fileW, fileH) {
  const placement = computeSheetPlacement(shape, {});
  return { sheetW: placement.sheetW, sheetH: placement.sheetH, ...containInPlacement(placement, fileW, fileH, 'center') };
}
