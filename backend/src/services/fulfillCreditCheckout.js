const { CREDIT_PACKS } = require('../utils/planLimits');

async function fulfillCreditCheckout(prisma, session) {
  if (session.mode !== 'payment' || session.metadata?.type !== 'credits' || session.payment_status !== 'paid') {
    return null;
  }
  const { pack, characters, organizationId } = session.metadata;
  const config = Object.hasOwn(CREDIT_PACKS, pack) && CREDIT_PACKS[pack];
  if (!config || characters !== String(config.characters) || !organizationId || !session.id
      || session.currency !== 'usd' || !Number.isSafeInteger(session.amount_total) || session.amount_total <= 0) {
    console.warn('Paid add-on Checkout has unexpected purchase details:', session.id);
    return null;
  }

  try {
    await prisma.$transaction(async (tx) => {
      // Enforce idempotency with the database's unique Checkout Session ID.
      await tx.creditPurchase.create({
        data: {
          organizationId,
          characters: config.characters,
          amountPaid: session.amount_total,
          stripeSessionId: session.id,
        },
      });
      await tx.subscription.update({
        where: { organizationId },
        data: { creditBalance: { increment: config.characters } },
      });
    });
  } catch (err) {
    if (err.code === 'P2002') return null;
    throw err; // Return an error to Stripe so transient failures can be retried.
  }
  return { organizationId, characters: config.characters };
}

module.exports = { fulfillCreditCheckout };
