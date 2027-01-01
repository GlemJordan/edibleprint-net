import { PDFDocument, rgb } from 'pdf-lib';
import { NextResponse } from 'next/server';
import { jwtVerify } from 'jose';
import { cookies } from 'next/headers';
import { Resend } from 'resend';
import Stripe from 'stripe';
import { pageSizePtForShape, computeSheetPlacement, isWholeSheetShape, wholeSheetLabel, shapeDisplayLabel, customShapeLabel, fitRasterInPlacement } from '../../../lib/paper-config.js';
import { resolveMaterial, materialDisplayLabel } from '../../../lib/material-config.js';
import { shapeSupportsCutGuide } from '../../../lib/cut-guide-config.js';
import { drawCutGuideOnPage } from '../../../lib/generate-pdf.js';
import { CATALOG_SIZES } from '../../../lib/catalog-sizes.js';
import { BUSINESS_ADDRESS_ONE_LINE } from '../../../lib/business-info.js';
import { buildPdfFilename } from '../../../lib/pdf-filename.js';
import { looksLikeCheckoutSessionId, paidDownloadFromSession } from '../../../lib/pdf-download-session.js';

const isTest = process.env.STRIPE_MODE === 'test';
const stripeKey = isTest
  ? (process.env.STRIPE_SECRET_KEY_TEST || process.env.STRIPE_SECRET_KEY)
  : (process.env.STRIPE_SECRET_KEY_LIVE || process.env.STRIPE_SECRET_KEY);

/**
 * A customer's PDF: { sessionId } is all the browser gets to say. Whether it
 * was paid, what design it was for and who to email all come from Stripe.
 * @returns {Promise<{ design: object, imageBytes: Buffer } | { error: string, status: number }>}
 */
async function loadPaidDesign(sessionId) {
  if (!looksLikeCheckoutSessionId(sessionId)) return { error: 'Unauthorized', status: 403 };

  let session;
  try {
    // Built here rather than at import: the admin download doesn't need Stripe.
    session = await new Stripe(stripeKey).checkout.sessions.retrieve(sessionId);
  } catch (e) {
    if (e?.statusCode === 404) return { error: 'Unauthorized', status: 403 };
    console.error('[GENERATE-PDF] Stripe lookup failed:', e?.message);
    return { error: 'Could not verify the payment right now', status: 502 };
  }

  const design = paidDownloadFromSession(session);
  if (!design) return { error: 'Unauthorized', status: 403 };

  try {
    if (!design.imageUrl) throw new Error('no design image on the session');
    const res = await fetch(design.imageUrl);
    if (!res.ok) throw new Error(`image fetch returned ${res.status}`);
    return { design, imageBytes: Buffer.from(await res.arrayBuffer()) };
  } catch (e) {
    console.error('[GENERATE-PDF] PAID download without a usable image:', sessionId, e.message);
    return { error: 'Could not load the design image', status: 502 };
  }
}

/** The admin's own download from the editor: the design comes in the request. */
function readAdminDesign(body) {
  const { imageDataUrl, pdfFilename, shape, material, sizeInches, sizeId, customW, customH, customShapeKind, cutGuide } = body;
  return {
    design: {
      shape, material, sizeInches, sizeId, customW, customH, customShapeKind, cutGuide,
      customerEmail: null, // never emailed to anyone
      // The editor names the file via lib/pdf-filename.js. Falls back to a
      // generic name rather than failing the download outright.
      filename: pdfFilename || buildPdfFilename({ purchaseDate: Date.now(), fallbackId: shape }),
    },
    imageBytes: Buffer.from(imageDataUrl.replace(/^data:image\/(png|jpeg|jpg);base64,/, ''), 'base64'),
  };
}

export async function POST(request) {
  const body = await request.json();

  // Verify auth: admin cookie OR a purchase Stripe confirms as paid
  const cookieStore = await cookies();
  const adminToken = cookieStore.get('ep_admin')?.value;
  let isAdmin = false;

  if (adminToken) {
    try {
      const secret = new TextEncoder().encode(process.env.ADMIN_JWT_SECRET);
      const { payload } = await jwtVerify(adminToken, secret);
      if (payload.email === process.env.ADMIN_EMAIL && payload.role === 'admin') {
        isAdmin = true;
      }
    } catch {
      // invalid token
    }
  }

  if (!isAdmin && !body.sessionId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  }

  const source = body.sessionId ? await loadPaidDesign(body.sessionId) : readAdminDesign(body);
  if (source.error) {
    return NextResponse.json({ error: source.error }, { status: source.status });
  }
  const { imageBytes } = source;
  const { shape, material, sizeInches, sizeId, customW, customH, customShapeKind, cutGuide, customerEmail, filename } = source.design;
  const resolvedMaterial = resolveMaterial({ shape, material });

  // Page size — A4 for every shape (see lib/paper-config.js), read from
  // the one shared function rather than hardcoded here.
  const pageSize = pageSizePtForShape(shape);
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([pageSize.w, pageSize.h]);

  // PNG files always start with 0x89 'PNG'; everything else here is a JPEG.
  const isPng = imageBytes.subarray(0, 4).toString('latin1') === '\x89PNG';
  const embeddedImage = isPng
    ? await pdfDoc.embedPng(imageBytes)
    : await pdfDoc.embedJpg(imageBytes);

  // Same placement function the print-preview modal uses (app/page.js) — so
  // this can't diverge from what the customer was shown before checkout.
  const PT_PER_IN = 72;
  const placement = computeSheetPlacement(shape, { w: sizeInches }, customW, customH);
  // Same guard as lib/generate-pdf.js: never stretch a raster whose
  // proportions don't match the current box (see fitRasterInPlacement()).
  const fit = fitRasterInPlacement(shape, placement, embeddedImage.width, embeddedImage.height);
  const imgWidthPt  = fit.designW * PT_PER_IN;
  const imgHeightPt = fit.designH * PT_PER_IN;
  const x = fit.offsetX * PT_PER_IN;
  // PDF origin is bottom-left; offsetY is measured from the top.
  const y = (placement.sheetH - fit.offsetY - fit.designH) * PT_PER_IN;

  page.drawImage(embeddedImage, { x, y, width: imgWidthPt, height: imgHeightPt });

  // Cut guide — vector overlay, not baked into imageDataUrl above (see
  // lib/generate-pdf.js's generatePrintPdf() doc comment for why); shares
  // the actual drawing with that function so this single-item download path
  // can't draw a different line than the full order pipeline does.
  //
  // sizeInches here is the SHEET width for multicircle (see sizeW in
  // app/page.js's callers) — not the per-circle size lib/generate-pdf.js's
  // own cutGuideSizeObj() expects — so multicircle's guide grid is built
  // from sizeId (an exact catalog lookup) instead, when the caller sent one.
  if (cutGuide === true && shapeSupportsCutGuide(shape, customShapeKind)) {
    const cutGuideSizeObj = shape === 'multicircle'
      ? (CATALOG_SIZES.multicircle.find((s) => s.id === sizeId) || { w: sizeInches })
      : { w: sizeInches };
    drawCutGuideOnPage(page, { shape, customShapeKind, sizeObj: cutGuideSizeObj, customW, customH });
  }

  // Whole-sheet shapes (fullsheet/bwsheet/multicircle/waferletter) have no
  // per-item size — labeling them with the sheet's own raw width would
  // print a long unformatted number, so they get the sheet format (A4)
  // instead. Computed once here and reused below for the customer email so
  // both can't drift or repeat the same bug separately.
  const isWholeSheet = isWholeSheetShape(shape);
  const customPrefix = shape === 'custom' && customShapeKind && customShapeKind !== 'rectangle'
    ? customShapeLabel(customShapeKind) + ' ' : '';
  const sizeLabel = shape === 'custom'
    ? `${customPrefix}${customW}" × ${customH}"`
    : isWholeSheet ? wholeSheetLabel(shape, customShapeKind, customW, customH)
    : sizeInches ? `${sizeInches}"` : '';
  page.drawText(`EdiblePrint · ${materialDisplayLabel(resolvedMaterial).toUpperCase()} · ${shapeDisplayLabel(shape).toUpperCase()}${isWholeSheet ? ' · ' : ' '}${sizeLabel}`, {
    x: 30,
    y: 18,
    size: 7,
    color: rgb(0.65, 0.65, 0.65),
  });

  const pdfBytes = await pdfDoc.save();

  // Send PDF as email attachment to paying customer (never to admin)
  if (customerEmail && !isAdmin && process.env.RESEND_API_KEY) {
    try {
      const resend = new Resend(process.env.RESEND_API_KEY);
      const pdfBase64 = Buffer.from(pdfBytes).toString('base64');

      const emailResult = await resend.emails.send({
        from: 'EdiblePrint.ca <orders@edibleprint.ca>',
        to: customerEmail,
        subject: 'Your EdiblePrint PDF download',
        html: `
          <div style="font-family: sans-serif; max-width: 540px; padding: 24px;">
            <h2 style="color: #1B6B4A; margin-top: 0;">Your PDF is ready</h2>
            <p>Thank you for your purchase. Attached is your custom edible print design as a print-ready PDF in A4 format.</p>
            <div style="background: #F5F5F5; padding: 14px 18px; border-radius: 8px; margin: 18px 0; font-size: 14px;">
              <strong>Order details:</strong><br>
              Shape: ${shapeDisplayLabel(shape)}${sizeLabel ? `<br>Size: ${sizeLabel}` : ''}<br>
              Material: <strong>${materialDisplayLabel(resolvedMaterial)}</strong>
            </div>
            <p style="font-size: 13px; color: #666;">
              <strong>How to print:</strong> Open the attached PDF and print at 100% scale (no fit-to-page) on ${resolvedMaterial === 'wafer' ? 'edible wafer paper' : 'edible icing sheets'} using a food-safe printer.
            </p>
            <p style="font-size: 12px; color: #888; margin-top: 24px;">
              Need help? Reply to this email.<br>
              EdiblePrint.ca — ${BUSINESS_ADDRESS_ONE_LINE}
            </p>
          </div>
        `,
        text: `Your PDF is ready\n\n`
          + `Thank you for your purchase. Attached is your custom edible print design as a print-ready PDF in A4 format.\n\n`
          + `Order details:\nShape: ${shapeDisplayLabel(shape)}${sizeLabel ? `\nSize: ${sizeLabel}` : ''}\nMaterial: ${materialDisplayLabel(resolvedMaterial)}\n\n`
          + `How to print: Open the attached PDF and print at 100% scale (no fit-to-page) on ${resolvedMaterial === 'wafer' ? 'edible wafer paper' : 'edible icing sheets'} using a food-safe printer.\n\n`
          + `Need help? Reply to this email.\n`
          + `EdiblePrint.ca — ${BUSINESS_ADDRESS_ONE_LINE}`,
        attachments: [
          {
            filename,
            content: pdfBase64,
          },
        ],
      // Reloading /download-pdf downloads the file again but must not email it
      // again: Resend drops a repeated key for 24 hours.
      }, { idempotencyKey: `pdf-download/${body.sessionId}` });
      console.log('[GENERATE-PDF] Email sent to customer:', JSON.stringify(emailResult));
    } catch (emailError) {
      // Don't fail the download if email fails — just log it
      console.error('[GENERATE-PDF] Email send failed:', emailError);
    }
  }

  return new NextResponse(pdfBytes, {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
}
