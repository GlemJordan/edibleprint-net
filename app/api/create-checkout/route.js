import Stripe from 'stripe';
import { NextResponse } from 'next/server';
import {
  getShippingCost, getShippingPackages, getShippingMethod, normalizeShippingMethod, DEFAULT_SHIPPING_METHOD,
  validateSheetQuantities, isMethodAvailable, TRACKED_UNAVAILABLE_MESSAGE,
} from '../../../lib/shipping-config.js';
import { CATALOG_PRICES, customShapePrice } from '../../../lib/catalog-prices.js';
import { isValidEmail } from '../../../lib/validate-email.js';
import { UPLOAD_FIT_SHAPES, parseBwSizeLabel, BWSHEET_DESIGN_IN } from '../../../lib/paper-config.js';
import { shapeSupportsMaterial, resolveMaterial } from '../../../lib/material-config.js';
import { shapeSupportsCut, cutSurchargeFor } from '../../../lib/cutting-config.js';
import { shapeSupportsCutGuide, encodeCustomShapeKind } from '../../../lib/cut-guide-config.js';
import { getBaseUrl } from '../../../lib/site-config.js';

const isTest = process.env.STRIPE_MODE === 'test';
// NOTE: STRIPE_SECRET_KEY_LIVE must be sk_live_... (a full Secret Key).
// If it starts with rk_live_... it is a Restricted Key and cannot create Checkout Sessions.
const stripeKey = isTest
  ? (process.env.STRIPE_SECRET_KEY_TEST || process.env.STRIPE_SECRET_KEY)
  : (process.env.STRIPE_SECRET_KEY_LIVE || process.env.STRIPE_SECRET_KEY);

// Publishable key follows the same test/live split so frontend and backend stay in sync.
// Deprecated NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY kept as final fallback.
export const stripePublishableKey = isTest
  ? (process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY_TEST  || process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY)
  : (process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY_LIVE  || process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY);

const stripe = new Stripe(stripeKey);

export async function POST(request) {
  try {
    const body = await request.json();
    const {
      customerName, customerEmail, customerPhone,
      shippingAddress, shippingCity, shippingProvince, shippingPostal,
      shippingMethod: shippingMethodInput,
      neededByDate: neededByDateInput,
      designConfirmed, designConfirmedAt,
      designs,
    } = body;

    if (!Array.isArray(designs) || designs.length === 0) {
      return NextResponse.json({ error: 'No designs provided' }, { status: 400 });
    }

    // Quantity is money twice over: it multiplies each design's price below
    // AND sets how many packages the order ships in. It used to be trusted as
    // sent, so 0, a negative, a decimal or a numeric string got through and a
    // customer could pay less than the print cost. Every quantity must be a
    // whole number from 1 to the per-design cap, and the order's total sheets
    // can't pass the per-order cap (or its design count the metadata's).
    // `sheets` from here on is the ONLY sheet count anything uses.
    const sheetCheck = validateSheetQuantities(designs.map((d) => d?.quantity));
    if (!sheetCheck.ok) {
      return NextResponse.json({ error: sheetCheck.error }, { status: 400 });
    }
    const sheets = sheetCheck.sheets;

    if (!isValidEmail(customerEmail)) {
      return NextResponse.json({ error: 'Invalid email address' }, { status: 400 });
    }

    // The client only SELECTS a shipping method ('pickup' | 'standard' |
    // 'tracked', or the legacy 'shipping' alias from tabs opened before the
    // catalog existed — normalized to 'standard' here so the old value is
    // never stored). Anything else is rejected; only a missing value
    // defaults, to 'standard', which is what every pre-catalog client
    // effectively got. Any shippingCost the client sent is ignored.
    const shippingMethod = shippingMethodInput == null
      ? DEFAULT_SHIPPING_METHOD
      : normalizeShippingMethod(shippingMethodInput);
    if (shippingMethod === null) {
      return NextResponse.json({ error: 'Invalid shipping method' }, { status: 400 });
    }
    const isPickup = shippingMethod === 'pickup';
    const shippingInfo = isPickup ? null : getShippingMethod(shippingMethod);

    // Optional "needed by" date — validated as a real YYYY-MM-DD calendar
    // date, stored verbatim. Informational only: it never affects price.
    let neededByDate = '';
    if (neededByDateInput != null && neededByDateInput !== '') {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(neededByDateInput));
      const real = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
      if (!real || real.toISOString().slice(0, 10) !== neededByDateInput) {
        return NextResponse.json({ error: 'Invalid needed-by date' }, { status: 400 });
      }
      neededByDate = neededByDateInput;
    }

    // Tracked ships in one envelope with a fixed capacity: an order past it
    // can't take that method, whatever the browser's selector said.
    if (!isPickup && !isMethodAvailable(shippingMethod, sheets)) {
      return NextResponse.json({ error: TRACKED_UNAVAILABLE_MESSAGE }, { status: 400 });
    }

    // Shipping cost is recomputed server-side from lib/shipping-config.js
    // (per package, from the validated sheet count), never trusted from the
    // client, so the charged amount can't be tampered with.
    const shippingCost = getShippingCost(shippingMethod, sheets);
    const shippingPackages = getShippingPackages(shippingMethod, sheets);

    // Every design's price is recomputed here from the catalog (by shape +
    // sizeId, or the area formula for shape === 'custom') and never trusted
    // from the client — the same principle already applied to shipping.
    // Fails closed: an unrecognized shape/sizeId rejects the request rather
    // than falling back to whatever price the client sent. Removing/editing
    // a design client-side can only ever reduce what's in this request, and
    // every remaining line still gets its own price recomputed here, so
    // neither action can be used to change what Stripe actually charges.
    // Material (icing vs wafer, lib/material-config.js) validated the same
    // fail-closed way as price: for a shape that offers a material choice,
    // the client must send a recognized value or the request is rejected —
    // silently defaulting an unrecognized value to icing risks printing a
    // customer's wafer order on the wrong stock with no error anywhere.
    // For a shape that doesn't offer the choice (bwsheet), material is
    // forced to icing regardless of what the client sent — there's no UI
    // for it there, so nothing legitimate would ever send anything else.
    let priceError = null;
    const designsSafe = designs.map((input) => {
      let d = input;
      // A B&W design is one circle or rectangle of up to 6.5" for a flat price.
      // Its size label is all the order keeps, and the print file, the cut
      // guide and the plotter outline are all rebuilt from it, so a label that
      // doesn't describe a shape we print is refused here. Which figure it is
      // comes from that same label, never from a separate field that could
      // contradict it. (A customer's own file is printed as supplied.)
      if (d.shape === 'bwsheet' && d.sourceType !== 'upload') {
        const bw = parseBwSizeLabel(d.size);
        if (!bw) {
          priceError = `Black & White prints must be a circle or rectangle of up to ${BWSHEET_DESIGN_IN}"`;
          return d;
        }
        d = { ...d, customShapeKind: bw.kind };
      }
      const price = d.shape === 'custom'
        ? customShapePrice(d.customW, d.customH)
        : CATALOG_PRICES[d.shape]?.[d.sizeId];
      if (price == null) {
        priceError = `Unrecognized price for shape "${d.shape}" size "${d.sizeId}"`;
        return d;
      }
      // Cut-to-shape surcharge (lib/cutting-config.js): same fail-closed
      // treatment as material below — forced to false/no-charge for a
      // shape+size that doesn't currently offer it (including while the
      // CUTTING_ENABLED flag is off, or for a size withdrawn with a null
      // surcharge — shapeSupportsCut() already covers both), regardless of
      // what the client sent. The surcharge is per sheet: it is part of the
      // unit price that quantity multiplies below. There's no UI to send anything
      // else from legitimately.
      // A customer's own file has no outline of ours to cut around.
      const cutToShape = shapeSupportsCut(d.shape, d.sizeId) && d.cutToShape === true && d.sourceType !== 'upload';
      const cutSurcharge = cutToShape ? cutSurchargeFor(d.shape, d.sizeId) : 0;
      // Cut guide (lib/cut-guide-config.js): free, so no price to enforce —
      // still forced to false the same fail-closed way as material/cutToShape
      // above whenever the shape+sub-shape combo doesn't actually support one
      // (including a Custom design with no customShapeKind sent), regardless
      // of what the client sent.
      // Also forced off whenever the design is cut to shape (cutToShape above,
      // already validated): we cut it ourselves, so no guide is printed — same
      // rule as resolveCutGuide(), enforced here whatever the browser sent.
      const cutGuide = shapeSupportsCutGuide(d.shape, d.customShapeKind) && d.cutGuide === true && !cutToShape;
      if (shapeSupportsMaterial(d.shape)) {
        if (d.material !== 'icing' && d.material !== 'wafer') {
          priceError = `Unrecognized material "${d.material}" for shape "${d.shape}"`;
          return d;
        }
        return { ...d, unitPrice: price + cutSurcharge, cutToShape, cutGuide };
      }
      return { ...d, unitPrice: price + cutSurcharge, material: 'icing', cutToShape, cutGuide };
    });
    if (priceError) {
      return NextResponse.json({ error: priceError }, { status: 400 });
    }

    // Per-design line items
    const designLineItems = designsSafe.map((d, i) => ({
      price_data: {
        currency: 'cad',
        product_data: {
          name: (designs.length > 1 ? 'Design ' + (i + 1) + ': ' : 'Edible Print: ') + d.quantity + 'x ' + d.size + ' (' + d.shape + ')',
          description: (d.sourceType === 'upload'
            ? (UPLOAD_FIT_SHAPES.includes(d.shape)
              ? 'Customer-supplied print-ready file, scaled to fit the printable area of ' + (resolveMaterial(d) === 'wafer' ? 'a wafer paper sheet' : 'a premium icing sheet')
              : 'Customer-supplied print-ready file, printed as-is on ' + (resolveMaterial(d) === 'wafer' ? 'wafer paper' : 'premium icing sheet'))
            : resolveMaterial(d) === 'wafer'
              ? 'Custom edible image print on wafer paper'
              : 'Custom edible image print on premium icing sheet')
            + (d.cutToShape ? `, cut to shape (+$${cutSurchargeFor(d.shape, d.sizeId).toFixed(2)} per sheet)` : ''),
        },
        unit_amount: Math.round(d.unitPrice * d.quantity * 100),
      },
      quantity: 1,
    }));

    const shippingAmount = Math.round(shippingCost * 100);

    // Metadata budget — Stripe's hard cap is 50 keys, and a 5-design editor
    // order WITH a needed-by date uses exactly 50: 11 order-level keys
    // (customerName, customerPhone, the 4 shippingAddress/City/Province/Postal,
    // shippingMethod, shippingCost, neededByDate, designConfirmed,
    // designConfirmedAt) + 4 packed design keys below (designCount, cutFlags,
    // cutGuideFlags, customShapeKinds) + 5 designs × 7 base keys = 35.
    // DO NOT ADD A KEY without removing one. That's why the package count is
    // not stored here: the webhook derives it with getShippingPackages() from
    // the d{i}_qty values and shippingMethod already in metadata, and saves it
    // on the order. d{i}_uploadMeta and d{i}_catalogId/d{i}_customText are each
    // only added for their own flow (upload / catalog respectively — a design
    // is never both, and those flows have one design), so ordinary editor
    // orders never get closer to the cap than they already were.
    // Each pair also doubles as its own sourceType marker: presence on a
    // design means "customer-supplied file" / "ready-made catalog design",
    // absence means the existing editor flow, so no separate
    // d{i}_sourceType key is needed for either.
    //
    // cutToShape is packed into ONE key (cutFlags, one '0'/'1' char per
    // design index) instead of a d{i}_cutToShape key per design — the
    // budget above is already tight enough that 5 more keys for a feature
    // that's off by default (lib/cutting-config.js) isn't worth risking a
    // 5-design order tipping over Stripe's cap.
    const designMeta = { designCount: String(designs.length) };
    designMeta.cutFlags = designsSafe.slice(0, 5).map((d) => (d.cutToShape ? '1' : '0')).join('');
    // Cut guide (lib/cut-guide-config.js): same one-key packing as cutFlags
    // above, for the same reason — the key budget can't spare a
    // d{i}_cutGuide per design. customShapeKinds packs the one extra piece
    // a Custom design's guide needs (which sub-shape it traces) the same
    // way, one character per design slot (encodeCustomShapeKind()) instead
    // of a d{i}_customShapeKind key.
    designMeta.cutGuideFlags = designsSafe.slice(0, 5).map((d) => (d.cutGuide ? '1' : '0')).join('');
    designMeta.customShapeKinds = designsSafe.slice(0, 5).map((d) => encodeCustomShapeKind(d.shape, d.customShapeKind)).join('');
    designsSafe.slice(0, 5).forEach((d, i) => {
      designMeta['d' + i + '_shape']    = String(d.shape || '').slice(0, 500);
      designMeta['d' + i + '_material'] = String(d.material || 'icing').slice(0, 20);
      designMeta['d' + i + '_size']     = String(d.size  || '').slice(0, 500);
      designMeta['d' + i + '_qty']      = String(d.quantity);
      designMeta['d' + i + '_price']    = String(d.unitPrice);
      designMeta['d' + i + '_notes']    = String(d.notes || '').slice(0, 500);
      designMeta['d' + i + '_imageUrl'] = String(d.imageUrl || 'No image').slice(0, 500);
      if (d.sourceType === 'upload') {
        designMeta['d' + i + '_uploadMeta'] = (
          'page=' + (d.selectedPage || 1) +
          ';pages=' + (d.pageCount || 1) +
          ';approvedAt=' + (d.approvedAt || '')
        ).slice(0, 500);
      }
      // catalogDesignId's mere presence marks this as a ready-made-design
      // order (app/designs/[id]/page.js) — same "presence is the marker,
      // no separate d{i}_sourceType key" convention as d{i}_uploadMeta above.
      if (d.catalogDesignId) {
        designMeta['d' + i + '_catalogId']   = String(d.catalogDesignId).slice(0, 200);
        designMeta['d' + i + '_customText']  = String(d.customText || '').slice(0, 200);
        // Only when the customer added their own photo — a catalog order is
        // always a single design, so this one extra key can't push a
        // 5-design editor order toward Stripe's 50-key cap.
        if (d.catalogPhoto === true) designMeta['d' + i + '_catalogPhoto'] = '1';
      }
    });

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'payment',
      customer_email: customerEmail,
      line_items: [
        ...designLineItems,
        // Pickup is $0 — no shipping line item shown for it at all.
        ...(isPickup ? [] : [{
          price_data: {
            currency: 'cad',
            product_data: {
              name: shippingInfo.label + ' (' + shippingInfo.carrier + ')'
                + (shippingPackages > 1 ? ' — ' + shippingPackages + ' packages' : ''),
            },
            unit_amount: shippingAmount,
          },
          quantity: 1,
        }]),
      ],
      metadata: {
        customerName,
        customerPhone: customerPhone || 'N/A',
        shippingAddress,
        shippingCity,
        shippingProvince,
        shippingPostal,
        shippingMethod,
        shippingCost: String(shippingCost || 0),
        // Only present when the customer gave one — Stripe's 50-key metadata
        // cap is already tight (see designMeta below). The carrier isn't
        // stored here: buildOrderRecord derives it from shippingMethod.
        ...(neededByDate ? { neededByDate } : {}),
        designConfirmed: String(designConfirmed || false),
        designConfirmedAt: designConfirmedAt || '',
        ...designMeta,
      },
      ...(!isPickup && shippingAddress ? {
        payment_intent_data: {
          shipping: {
            name: customerName,
            address: {
              line1: shippingAddress,
              city: shippingCity,
              state: shippingProvince,
              postal_code: shippingPostal,
              country: 'CA',
            },
          },
        },
      } : {}),
      success_url: getBaseUrl('http://localhost:3000') + '/success?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: getBaseUrl('http://localhost:3000') + '/cancel',
    });

    return NextResponse.json({ url: session.url });
  } catch (error) {
    console.error('Stripe error:', error);
    return NextResponse.json({ error: 'Error creating checkout session' }, { status: 500 });
  }
}
