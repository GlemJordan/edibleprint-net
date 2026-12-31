import Stripe from 'stripe';
import { NextResponse } from 'next/server';
import { paidDownloadFromSession } from '../../../lib/pdf-download-session.js';

const isTest = process.env.STRIPE_MODE === 'test';
const stripeKey = isTest
  ? (process.env.STRIPE_SECRET_KEY_TEST || process.env.STRIPE_SECRET_KEY)
  : (process.env.STRIPE_SECRET_KEY_LIVE || process.env.STRIPE_SECRET_KEY);
const stripe = new Stripe(stripeKey);

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const sessionId = searchParams.get('session_id');

  if (!sessionId) {
    return NextResponse.json({ verified: false, error: 'Missing session_id' }, { status: 400 });
  }

  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);

    // Just the answer and the file name: the design and the customer's email
    // stay on the server, app/api/generate-pdf reads them from Stripe itself.
    const purchase = paidDownloadFromSession(session);
    if (purchase) return NextResponse.json({ verified: true, filename: purchase.filename });

    return NextResponse.json({ verified: false }, { status: 403 });
  } catch (e) {
    console.error('verify-download-session error:', e);
    return NextResponse.json({ verified: false, error: e.message }, { status: 500 });
  }
}
