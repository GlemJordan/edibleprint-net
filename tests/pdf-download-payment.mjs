// The $3.99 "Download as PDF": nobody gets a PDF, or gets the site to send an
// email, unless Stripe itself says that purchase was paid. And nobody is sent to
// pay for a PDF whose design we failed to store.
//
// Runs the REAL route handlers in-process (no dev server, no network): Stripe's
// HTTPS transport answers from the SESSIONS table below, and fetch() serves the
// stored design and records what would have been emailed. Nothing external is
// touched and nothing is sent.
import https from 'https';
import { EventEmitter } from 'events';
import { register } from 'node:module';
import { PDFDocument } from 'pdf-lib';
import { SignJWT } from 'jose';

process.env.STRIPE_MODE = 'test';
process.env.STRIPE_SECRET_KEY_TEST = 'sk_test_download_check';
process.env.RESEND_API_KEY = 're_download_check';
process.env.ADMIN_EMAIL = 'owner@example.com';
process.env.ADMIN_JWT_SECRET = 'download-check-only';

// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const IMAGE_URL = 'https://res.cloudinary.com/demo/image/upload/order_1.png';

const paid = (over = {}, meta = {}) => ({
  id: 'cs_test_paid0001', object: 'checkout.session', payment_status: 'paid', created: 1798675200,
  customer_email: 'buyer@example.com',
  metadata: { type: 'pdf_download', shape: 'circular', material: 'icing', sizeInches: '6', cutGuide: 'true', cloudinaryUrl: IMAGE_URL, ...meta },
  ...over,
});
const SESSIONS = {
  cs_test_paid0001: paid(),
  cs_test_unpaid01: paid({ id: 'cs_test_unpaid01', payment_status: 'unpaid' }),
  // A paid order of printed sheets is not a PDF purchase.
  cs_test_order001: paid({ id: 'cs_test_order001' }, { type: undefined }),
  cs_test_noimage1: paid({ id: 'cs_test_noimage1' }, { cloudinaryUrl: '' }),
  cs_test_created1: { id: 'cs_test_created1', object: 'checkout.session', url: 'https://checkout.stripe.test/cs_test_created1' },
  cs_test_foreign1: paid({ id: 'cs_test_foreign1' }, { cloudinaryUrl: 'http://169.254.169.254/latest' }),
};

// ── Stripe transport stub ───────────────────────────────────────────────────
let stripeDown = false;
const stripeAsked = [];
const stripeCreated = []; // Checkout Sessions the site tried to open
https.request = (opts) => {
  const req = new EventEmitter();
  req.setTimeout = () => req;
  req.destroy = () => {};
  const chunks = [];
  req.write = (c) => { chunks.push(Buffer.from(c)); return true; };
  req.end = (c) => {
    if (c) chunks.push(Buffer.from(c));
    let id = decodeURIComponent(opts.path.split('/').pop());
    if (opts.method === 'POST') {
      stripeCreated.push(new URLSearchParams(Buffer.concat(chunks).toString()));
      id = 'cs_test_created1';
    } else stripeAsked.push(id);
    const res = new EventEmitter();
    res.headers = { 'request-id': 'req_test', 'stripe-should-retry': 'false' };
    res.setEncoding = () => {};
    res.statusCode = stripeDown ? 500 : SESSIONS[id] ? 200 : 404;
    const body = res.statusCode === 200 ? SESSIONS[id]
      : { error: { type: stripeDown ? 'api_error' : 'invalid_request_error', message: 'stub' } };
    req.emit('response', res);
    setImmediate(() => { res.emit('data', JSON.stringify(body)); res.emit('end'); });
  };
  setImmediate(() => req.emit('socket', { connecting: false }));
  return req;
};

// ── fetch stub: the stored design, and Resend ───────────────────────────────
const fetched = [];
const emails = [];
let uploadReply = () => Response.json({ url: IMAGE_URL }); // what /api/upload-image answers
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  fetched.push(u);
  if (u === IMAGE_URL) return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
  if (u.endsWith('/api/upload-image')) return uploadReply();
  if (u.startsWith('https://api.resend.com/')) {
    emails.push({ ...JSON.parse(init.body), key: new Headers(init.headers).get('idempotency-key') });
    return Response.json({ id: 'email_test' });
  }
  return new Response('unexpected ' + u, { status: 500 });
};

// 'next/server' needs its extension in plain Node, and cookies() only works
// inside a Next request, so it reads globalThis.__cookies here instead.
register('data:text/javascript,' + encodeURIComponent(`
  export async function resolve(s, c, next) {
    if (s === 'next/headers') return { url: 'data:text/javascript,' + encodeURIComponent("export async function cookies() { return { get: (n) => globalThis.__cookies?.[n] ? { value: globalThis.__cookies[n] } : undefined }; }"), shortCircuit: true };
    return next(s === 'next/server' ? 'next/server.js' : s, c);
  }`));

const { POST } = await import('../app/api/generate-pdf/route.js');
const { GET } = await import('../app/api/verify-download-session/route.js');
const { POST: CHECKOUT } = await import('../app/api/create-download-checkout/route.js');

const results = [];
const check = (test, pass, detail) => results.push({ test, pass: !!pass, ...(pass ? {} : { detail }) });
console.error = () => {}; // the refusals below log on purpose
const log = console.log; console.log = () => {};

async function generate(body) {
  const before = { emails: emails.length, fetched: fetched.length };
  const res = await POST(new Request('http://localhost:3000/api/generate-pdf', { method: 'POST', body: JSON.stringify(body) }));
  const bytes = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status, isPdf: bytes.subarray(0, 5).toString() === '%PDF-', bytes,
    disposition: res.headers.get('content-disposition'),
    emails: emails.slice(before.emails), fetched: fetched.slice(before.fetched),
  };
}
const refused = (r, status = 403) => r.status === status && !r.isPdf && r.emails.length === 0;
const brief = (r) => ({ status: r.status, isPdf: r.isPdf, emails: r.emails.map((e) => e.to), fetched: r.fetched });
const dataUrl = 'data:image/png;base64,' + PNG.toString('base64');

// ── Not paid ────────────────────────────────────────────────────────────────
let r = await generate({ imageDataUrl: dataUrl, shape: 'circular', sizeInches: 6, paymentVerified: true, customerEmail: 'stranger@example.com' });
check('a browser that just claims it paid gets no PDF and sends no email', refused(r), brief(r));
r = await generate({ imageDataUrl: dataUrl, shape: 'circular', sizeInches: 6 });
check('no session and no admin: refused', refused(r), brief(r));
r = await generate({ sessionId: 'cs_test_unpaid01' });
check('a session opened but never paid: refused', refused(r), brief(r));
r = await generate({ sessionId: 'cs_test_order001' });
check('a paid order of printed sheets does not unlock a PDF', refused(r), brief(r));
r = await generate({ sessionId: 'cs_test_doesnotexist' });
check('a made-up session id: refused', refused(r), brief(r));
const asked = stripeAsked.length;
for (const bad of ['../charges', 'pi_123', { id: 'x' }, ['cs_test_paid0001'], true]) {
  r = await generate({ sessionId: bad });
  check(`a malformed session id (${JSON.stringify(bad)}) is refused without asking Stripe`, refused(r) && stripeAsked.length === asked, brief(r));
}
globalThis.__cookies = { ep_admin: 'not-a-real-token' };
r = await generate({ imageDataUrl: dataUrl, shape: 'circular', sizeInches: 6 });
check('a forged admin cookie: refused', refused(r), brief(r));
globalThis.__cookies = null;

// ── Paid ────────────────────────────────────────────────────────────────────
r = await generate({ sessionId: 'cs_test_paid0001' });
const doc = r.isPdf ? await PDFDocument.load(r.bytes) : null;
check('paid: gets a one-page A4 PDF', r.status === 200 && doc?.getPageCount() === 1 && Math.round(doc.getPage(0).getWidth()) === 595, brief(r));
check('paid: the file is named after the purchase date and session', r.disposition === 'attachment; filename="301226-EP-PAID0001.pdf"', r.disposition);
check('paid: emailed once, to the buyer, with the PDF attached', r.emails.length === 1 && [r.emails[0].to].flat().join() === 'buyer@example.com' && r.emails[0].attachments?.[0]?.filename === '301226-EP-PAID0001.pdf', brief(r));
const firstKey = r.emails[0]?.key;

r = await generate({ sessionId: 'cs_test_paid0001', customerEmail: 'stranger@example.com', shape: 'fullsheet', imageDataUrl: dataUrl, pdfFilename: 'other.pdf' });
check('paid: extra fields from the browser change neither the recipient nor the file', r.status === 200 && [r.emails[0]?.to].flat().join() === 'buyer@example.com' && r.disposition.includes('EP-PAID0001') && /Shape: Round|Shape: Circular/i.test(r.emails[0].text), brief(r));
check('paid: reloading the page reuses the same email key, so Resend sends it once', firstKey === 'pdf-download/cs_test_paid0001' && r.emails[0]?.key === firstKey, { firstKey, second: r.emails[0]?.key });

// ── Paid, but something else fails: say so, never an unpaid-looking refusal ─
r = await generate({ sessionId: 'cs_test_noimage1' });
check('paid without a stored image: 502, no broken PDF, no email', refused(r, 502), brief(r));
r = await generate({ sessionId: 'cs_test_foreign1' });
check('an image address outside Cloudinary is never fetched', refused(r, 502) && r.fetched.length === 0, brief(r));
stripeDown = true;
r = await generate({ sessionId: 'cs_test_paid0001' });
check('Stripe unreachable: 502, no PDF on trust', refused(r, 502), brief(r));
stripeDown = false;

// ── Admin's own download from the editor ────────────────────────────────────
const token = await new SignJWT({ email: process.env.ADMIN_EMAIL, role: 'admin' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('5m').sign(new TextEncoder().encode(process.env.ADMIN_JWT_SECRET));
globalThis.__cookies = { ep_admin: token };
r = await generate({ imageDataUrl: dataUrl, shape: 'bwsheet', sizeInches: 8.27, pdfFilename: '301226-admin-preview.pdf', customerEmail: 'stranger@example.com' });
check('admin: still downloads straight from the editor, and nobody is emailed', r.status === 200 && r.isPdf && r.emails.length === 0 && r.disposition.includes('301226-admin-preview.pdf'), brief(r));
globalThis.__cookies = null;

// ── /api/verify-download-session ────────────────────────────────────────────
const verify = async (id) => { const res = await GET(new Request('http://localhost:3000/api/verify-download-session?session_id=' + id)); return { status: res.status, json: await res.json() }; };
let v = await verify('cs_test_paid0001');
check('verify: a paid session answers yes and the file name, nothing else', v.status === 200 && JSON.stringify(v.json) === JSON.stringify({ verified: true, filename: '301226-EP-PAID0001.pdf' }), v);
v = await verify('cs_test_unpaid01');
check('verify: an unpaid session answers no', v.status === 403 && v.json.verified === false, v);

// ── /api/create-download-checkout: no stored design, no charge ───────────────
async function checkout(reply) {
  uploadReply = reply;
  const before = stripeCreated.length;
  const res = await CHECKOUT(new Request('http://localhost:3000/api/create-download-checkout', {
    method: 'POST', body: JSON.stringify({ imageDataUrl: dataUrl, shape: 'circular', material: 'icing', sizeInches: 6, cutGuide: true, email: 'buyer@example.com' }),
  }));
  return { status: res.status, json: await res.json(), opened: stripeCreated.slice(before) };
}
// A route that throws is a bare 500 to the customer, not a reason to stop here.
const tryCheckout = (reply) => checkout(reply).catch((e) => ({ status: 500, json: { threw: e.message }, opened: [] }));
let c = await checkout(() => Response.json({ url: IMAGE_URL }));
check('checkout: with the design stored, Stripe is asked for $3.99 and gets its address',
  c.status === 200 && c.json.url === 'https://checkout.stripe.test/cs_test_created1' && c.opened.length === 1
  && c.opened[0].get('line_items[0][price_data][unit_amount]') === '399' && c.opened[0].get('metadata[cloudinaryUrl]') === IMAGE_URL, { ...c, opened: c.opened.map(String) });
const uploadFailures = {
  'the image service refuses it': () => Response.json({ error: 'Upload failed' }, { status: 500 }),
  'the image is too large for the server': () => new Response('Request Entity Too Large', { status: 413 }),
  'the answer carries no address': () => Response.json({}),
  'the answer is not an address of ours': () => Response.json({ url: 'https://example.test/x.png' }),
  'the connection drops': () => { throw new TypeError('fetch failed'); },
};
for (const [why, reply] of Object.entries(uploadFailures)) {
  c = await tryCheckout(reply);
  check(`checkout: when ${why}, no payment is opened and the customer is told so`,
    c.status === 502 && c.opened.length === 0 && !c.json.url && /have not been charged/.test(c.json.error), { status: c.status, json: c.json, opened: c.opened.length });
}

console.log = log;
for (const res of results) console.log(`${res.pass ? '✅' : '❌ FAIL'} ${res.test}${res.pass ? '' : ' ' + JSON.stringify(res.detail)}`);
const failures = results.filter((x) => !x.pass);
console.log(`\n${results.length - failures.length}/${results.length} passed`);
process.exit(failures.length ? 1 : 0);
