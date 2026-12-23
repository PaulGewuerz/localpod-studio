const express = require('express');
const router = require('express').Router();
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const prisma = require('../prisma');
const requireActiveSubscription = require('../middleware/requireActiveSubscription');
const requireAuth = require('../middleware/requireAuth');
const { CREDIT_PACKS } = require('../utils/planLimits');

const PRICE_IDS = {
  starter:   { monthly: process.env.STRIPE_STARTER_MONTHLY_PRICE_ID,   annual: process.env.STRIPE_STARTER_ANNUAL_PRICE_ID },
  solo:      { monthly: process.env.STRIPE_SOLO_MONTHLY_PRICE_ID,      annual: process.env.STRIPE_SOLO_ANNUAL_PRICE_ID },
  publisher: { monthly: process.env.STRIPE_PUBLISHER_MONTHLY_PRICE_ID, annual: process.env.STRIPE_PUBLISHER_ANNUAL_PRICE_ID },
};

router.post('/create-checkout-session', async (req, res) => {
  const { email, plan = 'publisher', interval = 'monthly' } = req.body;
  if (!email) return res.status(400).json({ error: 'email is required' });

  const priceId = PRICE_IDS[plan]?.[interval];
  if (!priceId) return res.status(400).json({ error: `No price configured for plan=${plan} interval=${interval}` });

  // 7-day free trial, card collected up front — Stripe auto-charges at trial
  // end. Mid-trial users keep their remaining days; expired trials and
  // returning Stripe customers get no trial (charged immediately).
  const user = await prisma.user.findFirst({
    where: { email },
    include: { organization: { include: { subscription: true } } },
  });
  const existingSub = user?.organization?.subscription;

  // Record the chosen plan on the subscription as soon as checkout starts, so a
  // brand-new account reflects its tier (e.g. Solo's 50k cap) immediately rather
  // than showing the default until checkout.session.completed lands. The webhook
  // re-confirms plan from the Stripe price once payment completes.
  if (user?.organization && existingSub) {
    await prisma.subscription.update({
      where: { organizationId: user.organization.id },
      data: { plan },
    });
  }

  let trialDays = 7;
  if (existingSub?.stripeSubscriptionId) {
    trialDays = 0;
  } else if (existingSub?.trialEndsAt) {
    trialDays = Math.max(0, Math.ceil((new Date(existingSub.trialEndsAt).getTime() - Date.now()) / (24 * 60 * 60 * 1000)));
  }

  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'subscription',
      customer_email: email,
      line_items: [{ price: priceId, quantity: 1 }],
      metadata: { plan, interval },
      ...(trialDays > 0 ? { subscription_data: { trial_period_days: trialDays } } : {}),
      allow_promotion_codes: true,
      success_url: `${process.env.FRONTEND_URL || 'https://app.localpod.co'}/studio?checkout=success`,
      cancel_url: `${process.env.FRONTEND_URL || 'https://app.localpod.co'}/onboarding`,
    });

    res.json({ url: session.url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/portal-session', requireActiveSubscription, async (req, res) => {
  const subscription = req.user.organization?.subscription;
  if (!subscription?.stripeCustomerId) {
    return res.status(400).json({ error: 'No billing account found' });
  }

  try {
    const session = await stripe.billingPortal.sessions.create({
      customer: subscription.stripeCustomerId,
      return_url: `${process.env.FRONTEND_URL || 'https://app.localpod.co'}/studio?nav=billing`,
    });
    res.json({ url: session.url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// One-time purchase of an add-on credit pack (extra TTS characters that top up
// the non-expiring Subscription.creditBalance). The pack's characters are stamped
// into session metadata so the webhook can credit the balance idempotently.
router.post('/buy-credits', requireActiveSubscription, async (req, res) => {
  const { pack } = req.body;
  const config = Object.hasOwn(CREDIT_PACKS, pack) && CREDIT_PACKS[pack];
  if (!config) return res.status(400).json({ error: `Unknown credit pack: ${pack}` });

  const priceId = process.env[config.priceEnv];
  if (!priceId) return res.status(500).json({ error: `No Stripe price configured for pack=${pack}` });

  const org = req.user.organization;
  const subscription = org?.subscription;
  const email = req.user.email;

  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [{ price: priceId, quantity: 1 }],
      // Attach to the existing Stripe customer when we have one so the purchase
      // shows on their billing history; otherwise fall back to their email.
      ...(subscription?.stripeCustomerId
        ? { customer: subscription.stripeCustomerId }
        : { customer_email: email }),
      metadata: {
        type: 'credits',
        pack,
        characters: String(config.characters),
        organizationId: org.id,
      },
      success_url: `${process.env.FRONTEND_URL || 'https://app.localpod.co'}/studio?nav=billing&credits=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${process.env.FRONTEND_URL || 'https://app.localpod.co'}/studio?nav=billing`,
    });

    res.json({ url: session.url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// A return URL alone is not proof of fulfillment. Check the purchase record
// for this session and this organization before the Billing page shows success.
router.get('/credit-purchases/:sessionId', requireAuth, async (req, res) => {
  const { sessionId } = req.params;
  if (!/^cs_(test|live)_[A-Za-z0-9_-]{8,240}$/.test(sessionId)) {
    return res.status(400).json({ error: 'Invalid checkout session' });
  }
  res.set('Cache-Control', 'no-store');
  const purchase = await prisma.creditPurchase.findFirst({
    where: { stripeSessionId: sessionId, organizationId: req.user.organization.id },
    select: {
      characters: true,
      organization: { select: { subscription: { select: { creditBalance: true } } } },
    },
  });
  if (!purchase) return res.json({ status: 'pending' });
  return res.json({
    status: 'fulfilled',
    characters: purchase.characters,
    creditBalance: purchase.organization.subscription?.creditBalance ?? null,
  });
});

module.exports = router;