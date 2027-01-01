// Black & White as a circle or rectangle of up to 6.5" for one flat price:
// the size rules, what the server accepts and charges, what the order keeps,
// and, in the real editor, that the file sent to print is the figure and size
// the customer chose, in grey, also in a browser that ignores canvas filters
// (Safari, so every iPhone).
//
// Fully isolated: Cloudinary, Stripe and /api/create-checkout are answered
// here, so nothing is uploaded or charged. The browser half needs a dev server.
import https from 'https';
import { EventEmitter } from 'events';
import { register } from 'node:module';
import fs from 'fs';
import path from 'path';
import os from 'os';
import sharp from 'sharp';
import {
  computeSheetPlacement, normalizeBwShape, bwSizeLabel, parseBwSizeLabel, fitRasterInPlacement,
  BW_DEFAULT_SHAPE, BW_SQUARE_SHAPE,
} from '../lib/paper-config.js';
import { parseDesignSizeForPdf, generatePrintPdf, cutGuidePaths } from '../lib/generate-pdf.js';
import { buildCutSvg } from '../lib/cut-svg.js';
import { buildOrderRecord } from '../lib/order-record.js';
import { decodeCustomShapeKind, resolveCutGuide } from '../lib/cut-guide-config.js';
import { launchBrowser, hydrated, WAIT } from './_stress.mjs';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ep-bw-'));
const results = [];
const check = (test, pass, detail) => results.push({ test, pass: !!pass, ...(pass ? {} : { detail }) });
const near = (a, b, tol = 0.01) => Math.abs(a - b) <= tol;

// ── Size rules and the label orders are stored with ─────────────────────────
check('starts as a 6" circle', bwSizeLabel(BW_DEFAULT_SHAPE) === '6" B&W Circle' && bwSizeLabel(undefined) === '6" B&W Circle');
check('the original product keeps its exact label', bwSizeLabel(BW_SQUARE_SHAPE) === '6.5"×6.5" B&W Square');
check('never larger than 6.5" nor smaller than 1"', bwSizeLabel({ kind: 'rectangle', w: 9, h: 0.2 }) === '6.5"×1" B&W Rectangle');
check("a circle's height is its width", normalizeBwShape({ kind: 'circle', w: 4, h: 6 }).h === 4);
for (const s of [BW_DEFAULT_SHAPE, BW_SQUARE_SHAPE, { kind: 'rectangle', w: 5.25, h: 3 }, { kind: 'circle', w: 6.5, h: 6.5 }]) {
  check(`label round-trips: ${bwSizeLabel(s)}`, JSON.stringify(parseBwSizeLabel(bwSizeLabel(s))) === JSON.stringify(s), parseBwSizeLabel(bwSizeLabel(s)));
}
for (const bad of ['7" B&W Circle', '6.5"×8" B&W Rectangle', '0.5" B&W Circle', '6"×6" B&W Circle', '6" B&W Square', 'B&W Sheet', '', undefined]) {
  check(`not a printable B&W size: ${JSON.stringify(bad)}`, parseBwSizeLabel(bad) === null);
}

// ── Orders from before the choice existed print exactly as they did ─────────
for (const size of ['6.5"×6.5" B&W Square', 'B&W Sheet']) {
  const p = parseDesignSizeForPdf({ shape: 'bwsheet', size });
  const pl = computeSheetPlacement('bwsheet', { w: p.sizeInches }, p.customW, p.customH);
  check(`older order "${size}": still the 6.5" square, centred`, pl.designW === 6.5 && pl.designH === 6.5 && near(pl.offsetX, (pl.sheetW - 6.5) / 2) && near(pl.offsetY, (pl.sheetH - 6.5) / 2), pl);
  check(`older order "${size}": square outline`, !/A /.test(cutGuidePaths({ shape: 'bwsheet', sizeObj: {}, customW: p.customW, customH: p.customH })[0]));
}

// ── The server ──────────────────────────────────────────────────────────────
process.env.STRIPE_MODE = 'test';
process.env.STRIPE_SECRET_KEY_TEST = 'sk_test_bw_check';
process.env.NEXT_PUBLIC_SITE_URL = 'http://localhost:3000';
const stripeCalls = [];
const realRequest = https.request;
https.request = () => {
  const req = new EventEmitter();
  const chunks = [];
  req.setTimeout = () => req;
  req.destroy = () => {};
  req.write = (c) => { chunks.push(Buffer.from(c)); return true; };
  req.end = (c) => {
    if (c) chunks.push(Buffer.from(c));
    stripeCalls.push(new URLSearchParams(Buffer.concat(chunks).toString()));
    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = { 'request-id': 'req_test' };
    res.setEncoding = () => {};
    req.emit('response', res);
    setImmediate(() => { res.emit('data', JSON.stringify({ id: 'cs_test_bw', url: 'https://checkout.stripe.test/cs' })); res.emit('end'); });
  };
  setImmediate(() => req.emit('socket', { connecting: false }));
  return req;
};
register('data:text/javascript,' + encodeURIComponent(
  `export async function resolve(s, c, next) { return next(s === 'next/server' ? 'next/server.js' : s, c); }`,
));
const { POST } = await import('../app/api/create-checkout/route.js');
async function checkout(design) {
  const before = stripeCalls.length;
  const res = await POST(new Request('http://localhost:3000/api/create-checkout', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      customerName: 'BW Test', customerEmail: 'bw@example.com', customerPhone: '', shippingMethod: 'pickup', designConfirmed: true,
      designs: [{ shape: 'bwsheet', sizeId: 'bw1', material: 'icing', quantity: 1, unitPrice: 0.01, notes: '', imageUrl: 'https://example.test/x.png', ...design }],
    }),
  }));
  const call = stripeCalls.length > before ? stripeCalls.at(-1) : null;
  return { status: res.status, json: await res.json(), cents: call && Number(call.get('line_items[0][price_data][unit_amount]')), meta: (k) => call?.get(`metadata[${k}]`) };
}
// What the webhook decodes and saves for a one-design order.
function saved(r) {
  const session = { customer_email: 'bw@example.com', amount_total: r.cents, metadata: { customerName: 'BW Test', shippingMethod: 'pickup' } };
  return buildOrderRecord(session, [{
    shape: r.meta('d0_shape'), material: 'icing', size: r.meta('d0_size'), qty: '1', price: r.meta('d0_price'), notes: 'None', imageUrl: 'https://example.test/x.png',
    cutToShape: r.meta('cutFlags') === '1', cutGuide: r.meta('cutGuideFlags') === '1',
    customShapeKind: decodeCustomShapeKind(r.meta('customShapeKinds')),
  }], 'EP-BW1', true).designs[0];
}
const mmOf = (design) => {
  const d = /<path d="([^"]+)"/.exec(buildCutSvg(design))[1];
  const n = d.match(/-?\d+(?:\.\d+)?/g).map(Number);
  return /A /.test(d) ? { kind: 'circle', w: n[0] - n[7], h: n[3] * 2 } : { kind: 'rectangle', w: n[2] - n[0], h: n[5] - n[1] };
};
for (const [size, kind, wIn, hIn] of [['6" B&W Circle', 'circle', 6, 6], ['6.5" B&W Circle', 'circle', 6.5, 6.5], ['5"×3" B&W Rectangle', 'rectangle', 5, 3], ['6.5"×6.5" B&W Square', 'rectangle', 6.5, 6.5]]) {
  // customShapeKind deliberately contradicts the label: the label decides.
  const r = await checkout({ size, customShapeKind: kind === 'circle' ? 'rectangle' : 'circle', cutGuide: true });
  check(`${size}: $9.99 whatever the browser says`, r.status === 200 && r.cents === 999, r.json);
  const d = saved(r);
  check(`${size}: the order keeps the figure, the size and the guide`, d.size === size && d.customShapeKind === kind && resolveCutGuide(d), d);
  const mm = mmOf(d);
  check(`${size}: the plotter outline is that figure, in real size`, mm.kind === kind && near(mm.w, wIn * 25.4) && near(mm.h, hIn * 25.4), mm);
}
{
  const r = await checkout({ size: '6" B&W Circle', cutToShape: true, cutGuide: true });
  check('cut to shape: $14.98, and no printed guide', r.status === 200 && r.cents === 1498 && r.meta('cutFlags') === '1' && r.meta('cutGuideFlags') === '0', r.cents);
}
for (const size of ['8" B&W Circle', '6.5"×9" B&W Rectangle', 'A4 Full Sheet', '']) {
  const r = await checkout({ size });
  check(`refused, never charged: ${JSON.stringify(size)}`, r.status === 400 && r.cents === null, { status: r.status, json: r.json });
}
https.request = realRequest;

// ── The editor ──────────────────────────────────────────────────────────────
const browser = await launchBrowser();

async function openBw({ noFilters = false, start, width = 1280 } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height: 1400 } });
  if (noFilters) {
    // Safari: the property exists on no canvas, so setting it does nothing.
    await ctx.addInitScript(() => Object.defineProperty(CanvasRenderingContext2D.prototype, 'filter', { get: () => undefined, set: () => {}, configurable: true }));
  }
  const page = await ctx.newPage();
  page.setDefaultTimeout(WAIT);
  const files = [], orders = [], alerts = [];
  page.on('dialog', (d) => { alerts.push(d.message()); d.accept(); });
  await page.route('https://api.cloudinary.com/**', async (r) => {
    const body = r.request().postDataBuffer();
    const from = body.indexOf('\r\n\r\n', body.indexOf('name="file"')) + 4;
    files.push(body.subarray(from, body.indexOf('\r\n------', from)));
    await r.fulfill({ json: { secure_url: 'https://res.cloudinary.com/test/image/upload/p.png' } });
  });
  await page.route('**/api/create-checkout', async (r) => { orders.push(r.request().postDataJSON()); await r.fulfill({ json: { url: BASE_URL + '/cancel' } }); });
  const colourFile = path.join(TMP_DIR, 'colour.png');
  await sharp({ create: { width: 900, height: 900, channels: 3, background: '#D02040' } }).png().toFile(colourFile);
  await page.goto(BASE_URL + (start ? `/?start=${start}` : ''), { waitUntil: 'networkidle' });
  if (!start) {
    const card = page.getByRole('button', { name: /Black & White/ }).first();
    await hydrated(page, card);
    await card.click();
  }
  await page.locator('input[type="file"][accept="image/*,.pdf"]').setInputFiles(colourFile);
  await page.getByText('Figure', { exact: true }).waitFor();
  return { ctx, page, files, orders, alerts };
}
async function placeOrder(s) {
  await s.page.waitForTimeout(700); // the 300 DPI file is redrawn 150 ms after the last change
  await s.page.getByRole('button', { name: 'Continue →' }).click();
  await s.page.getByRole('heading', { name: 'Shipping & Payment' }).waitFor();
  await s.page.getByText('Free Pickup — London, ON').click();
  await s.page.locator('input[placeholder="Jane Smith"]').fill('BW Test');
  await s.page.locator('input[placeholder="jane@email.com"]').fill('bw@example.com');
  const summary = (await s.page.locator('h3', { hasText: 'Order Summary' }).locator('..').innerText()).replace(/\s+/g, ' ');
  await s.page.getByLabel(/I have reviewed my design/).check();
  await s.page.getByRole('button', { name: 'Place Order →' }).click();
  for (let i = 0; i < 100 && !s.orders.length; i++) await s.page.waitForTimeout(200);
  return { design: s.orders[0]?.designs[0], file: s.files[0], summary };
}
// Size of what was printed (every pixel that isn't white paper), in inches at 300 DPI.
async function inspect(file) {
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  let x0 = Infinity, x1 = -1, y0 = Infinity, y1 = -1, maxColour = 0;
  for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
    const i = (y * info.width + x) * 3;
    maxColour = Math.max(maxColour, Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]));
    if (data[i] < 200) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  }
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  // A point near the figure's corner: paper for a circle, ink for a rectangle.
  const corner = (Math.round(cy - (y1 - y0) * 0.45) * info.width + Math.round(cx - (x1 - x0) * 0.45)) * 3;
  return { page: [info.width, info.height], w: (x1 - x0 + 1) / 300, h: (y1 - y0 + 1) / 300, centred: near(cx, info.width / 2, 2) && near(cy, info.height / 2, 2), cornerInked: data[corner] < 200, maxColour };
}

// A 6" circle, straight from the home page card, with nothing changed.
for (const noFilters of [false, true]) {
  const tag = noFilters ? 'no canvas filters (iPhone)' : 'default';
  const s = await openBw({ noFilters });
  check(`${tag}: opens as a circle with a 6" diameter`, await s.page.getByRole('button', { name: /Circle$/ }).getAttribute('aria-pressed') === 'true'
    && await s.page.getByLabel('Diameter (inches)').inputValue() === '6');
  const o = await placeOrder(s);
  check(`${tag}: ordered as 6" B&W Circle`, o.design?.size === '6" B&W Circle' && o.design?.shape === 'bwsheet', { design: o.design, alerts: s.alerts });
  check(`${tag}: the order summary names it`, o.summary.includes('1x 6" B&W Circle'));
  const px = o.file && await inspect(o.file);
  check(`${tag}: the print file is a 6" circle, centred on the sheet, filled by the image`, px && near(px.w, 6, 0.02) && near(px.h, 6, 0.02) && px.centred && !px.cornerInked, px);
  check(`${tag}: the print file has no colour at all`, px && px.maxColour <= 2, px);
  await s.ctx.close();

  if (!noFilters) {
    // The production PDF: the sheet covers the page, and the guide is the circle's edge.
    const p = parseDesignSizeForPdf(o.design);
    const pl = computeSheetPlacement('bwsheet', { w: p.sizeInches }, p.customW, p.customH);
    const fit = fitRasterInPlacement('bwsheet', pl, px.page[0], px.page[1]);
    check('PDF: the sheet image covers the page and its circle sits on the guide', fit.designW === pl.sheetW && near(px.w * (fit.designW / (px.page[0] / 300)), pl.designW, 0.02), { fit, pl });
    const pdf = await generatePrintPdf({ imageUrl: 'data:image/jpeg;base64,' + o.file.toString('base64'), shape: 'bwsheet', ...p, cutGuide: true, customShapeKind: 'circle' });
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const pg = await (await pdfjs.getDocument({ data: new Uint8Array(pdf), useSystemFonts: true }).promise).getPage(1);
    const text = (await pg.getTextContent()).items.map((i) => i.str).join(' ');
    check('PDF: the footer states the figure and size', /B&W SHEET · 6" Circle · A4/.test(text), text);
    const ops = (await pg.getOperatorList()).fnArray;
    check('PDF: the guide is drawn', ops.includes(pdfjs.OPS.constructPath));
  }
}

// A typed rectangle: limits, half-typed values, and text that stays inside.
{
  const s = await openBw();
  const { page } = s;
  await page.getByRole('button', { name: /Rectangle$/ }).click();
  const w = page.getByLabel('Width (inches)'), h = page.getByLabel('Height (inches)');
  check('circle → rectangle keeps the size (6" × 6")', await w.inputValue() === '6' && await h.inputValue() === '6');
  await w.click(); await w.press('Control+a'); await w.pressSequentially('5.5');
  await h.click(); await h.press('Control+a'); await h.pressSequentially('12');
  check('typing 5.5 works, and 12 stops at 6.5', await w.inputValue() === '5.5' && await h.inputValue() === '6.5', [await w.inputValue(), await h.inputValue()]);
  await h.press('Control+a'); await h.pressSequentially('3');
  await w.press('Control+a'); await w.press('Delete');
  check('an emptied box stays empty while typing', await w.inputValue() === '');
  await h.focus();
  check('leaving it empty goes back to the size in use', await w.inputValue() === '5.5');
  const o = await placeOrder(s);
  check('ordered as 5.5"×3" B&W Rectangle', o.design?.size === '5.5"×3" B&W Rectangle', o.design);
  const px = o.file && await inspect(o.file);
  check('the print file is a 5.5" × 3" rectangle, centred', px && near(px.w, 5.5, 0.02) && near(px.h, 3, 0.02) && px.centred && px.cornerInked, px);
  await s.ctx.close();
}

// The "6.5 x 6.5 Square" product page sells exactly that.
{
  const s = await openBw({ start: 'bw1' });
  check('product page link: opens the 6.5" × 6.5" square', await s.page.getByLabel('Width (inches)').inputValue() === '6.5' && await s.page.getByLabel('Height (inches)').inputValue() === '6.5');
  await s.ctx.close();
}
await browser.close();

const failures = results.filter((r) => !r.pass);
console.log(JSON.stringify(failures, null, 2));
for (const r of results) console.log((r.pass ? 'PASS ' : 'FAIL ') + r.test);
console.log(`\n${results.length - failures.length}/${results.length} passed.`);
process.exit(failures.length ? 1 : 0);
