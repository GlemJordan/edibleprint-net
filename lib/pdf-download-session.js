// What a PAID "Download as PDF" purchase ($3.99) actually bought, read from
// its Stripe Checkout Session. Shared by the two routes behind
// /download-pdf so they can't disagree on what counts as paid.
//
// Everything comes from the session itself (metadata written server-side by
// app/api/create-download-checkout), never from the browser: the design, the
// size, and above all who gets the email.

import { buildPdfFilename, orderNumberFromSessionId } from './pdf-filename.js';

// Where app/api/upload-image stores the design. Anything else in the metadata
// is not something this flow wrote, so the server won't go fetch it.
const IMAGE_URL_PREFIX = 'https://res.cloudinary.com/';

/**
 * Checked before charging (app/api/create-download-checkout) and again before
 * generating the PDF, so what gets sold is always something we can deliver.
 * @param {unknown} url
 * @returns {boolean}
 */
export function isStoredDesignUrl(url) {
  return typeof url === 'string' && url.startsWith(IMAGE_URL_PREFIX);
}

/**
 * @param {unknown} id
 * @returns {boolean} whether it's worth asking Stripe about at all
 */
export function looksLikeCheckoutSessionId(id) {
  return typeof id === 'string' && /^cs_[A-Za-z0-9_]{1,200}$/.test(id);
}

/**
 * @param {object} session  Stripe Checkout Session, as retrieved from Stripe
 * @returns {null | {
 *   shape: string, material: string, sizeInches: number|null, sizeId: string,
 *   customW: number|null, customH: number|null, customShapeKind: string,
 *   cutGuide: boolean, imageUrl: string, customerEmail: string|null, filename: string,
 * }} null when the session isn't a paid PDF download
 */
export function paidDownloadFromSession(session) {
  const meta = session?.metadata || {};
  if (session?.payment_status !== 'paid' || meta.type !== 'pdf_download') return null;
  return {
    shape: meta.shape,
    material: meta.material || 'icing',
    sizeInches: parseFloat(meta.sizeInches) || null,
    sizeId: meta.sizeId || '',
    customW: parseFloat(meta.customW) || null,
    customH: parseFloat(meta.customH) || null,
    customShapeKind: meta.customShapeKind || '',
    cutGuide: meta.cutGuide === 'true',
    imageUrl: isStoredDesignUrl(meta.cloudinaryUrl) ? meta.cloudinaryUrl : '',
    customerEmail: session.customer_email || session.customer_details?.email || null,
    // No customer name is collected for this purchase (only email), so the
    // file is named after an order-style id. Stripe timestamps are Unix seconds.
    filename: buildPdfFilename({
      purchaseDate: session.created ? session.created * 1000 : Date.now(),
      fallbackId: orderNumberFromSessionId(session.id),
    }),
  };
}
