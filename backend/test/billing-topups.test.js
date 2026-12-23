// Run against an empty, initialized local PostgreSQL database named localpod_test.
// Example: LOCALPOD_TEST_DATABASE_URL=postgresql://postgres:password@127.0.0.1:5432/localpod_test node --test test/billing-topups.test.js
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { after, before, test } = require('node:test');
const express = require('express');
const Stripe = require('stripe');

const rawUrl = process.env.LOCALPOD_TEST_DATABASE_URL;
const running = rawUrl
  ? new URL(rawUrl)
  : null;
if (running) {
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(running.hostname));
  assert.equal(running.pathname, '/localpod_test');
  process.env.DATABASE_URL = running.toString();
}
process.env.NODE_ENV = 'production';
process.env.STRIPE_SECRET_KEY = 'sk_test_localpod_fixture';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_localpod_fixture';
process.env.STRIPE_CREDITS_25K_PRICE_ID = 'price_test_fixture';
process.env.FRONTEND_URL = 'http://127.0.0.1:3000';

const notifications = [];
const stored = new Set();
const nativeFetch = global.fetch;
let ttsHandler = async () => Response.json({ audio_base64: 'AAECAw==' });
let failUpload = false;
let lastCheckout;
let prisma, generateDraftEpisode, generateDigestEpisode, generateApiKey, server, base;

function stub(file, exports) {
  const id = require.resolve(file);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
function signed(event) {
  const payload = JSON.stringify(event);
  const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Stripe-Signature': stripe.webhooks.generateTestHeaderString({
        payload,
        secret: process.env.STRIPE_WEBHOOK_SECRET,
      }),
    },
    body: payload,
  };
}

before(async () => {
  if (!running) return;
  stub('../src/supabase', {
    supabase: {},
    supabaseAdmin: { storage: { from: () => ({
      upload: async path => {
        if (failUpload) return { error: new Error('fixture storage failure') };
        stored.add(path);
        return { error: null };
      },
      getPublicUrl: path => ({ data: { publicUrl: 'http://127.0.0.1/audio/' + path } }),
      remove: async paths => { paths.forEach(path => stored.delete(path)); return { error: null }; },
    }) } },
  });
  stub('../src/email', {});
  stub('../src/notify', { sendSMS: async message => { notifications.push(message); } });
  stub('../src/services/provisionShow', {});
  const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
  stripe.checkout.sessions.create = async options => {
    lastCheckout = options;
    return { url: 'https://checkout.stripe.com/test-fixture' };
  };
  stub('stripe', () => stripe);
  global.fetch = (url, options) => {
    assert.equal(new URL(url).hostname, 'api.elevenlabs.io');
    return ttsHandler(url, options);
  };
  prisma = require('../src/prisma');
  ({ generateDraftEpisode, generateDigestEpisode } = require('../src/services/generateEpisode'));
  ({ generateApiKey } = require('../src/utils/apiKeys'));
  const app = express();
  app.use('/webhooks', require('../src/routes/webhooks'));
  app.use(express.json());
  app.use('/billing', require('../src/routes/billing'));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  global.fetch = nativeFetch;
  if (server) await new Promise(resolve => server.close(resolve));
  if (prisma) await prisma.$disconnect();
});

async function makeOrg(creditBalance, usedChars = 0) {
  const apiKey = generateApiKey();
  const org = await prisma.organization.create({
    data: {
      name: 'Fixture organization',
      subscription: { create: { plan: 'solo', status: 'active', creditBalance } },
      users: { create: { email: `${apiKey.keyHash}@example.test` } },
      apiKeys: { create: { name: 'Fixture', keyPrefix: apiKey.keyPrefix, keyHash: apiKey.keyHash } },
      shows: { create: { name: 'Fixture show' } },
    },
    include: { subscription: true, shows: true },
  });
  const show = org.shows[0];
  if (usedChars) {
    await prisma.episode.create({ data: { title: 'Prior monthly usage', showId: show.id, characterCount: usedChars } });
  }
  return { org, show, voiceElevenLabsId: 'fixture-voice', auth: { Authorization: 'Bearer ' + apiKey.key } };
}
async function currentBalance(org) {
  return (await prisma.subscription.findUnique({ where: { organizationId: org.id } })).creditBalance;
}

const articleText = 'The newsroom opens on Monday. The staff will publish a short local update.';
const dbTest = (name, fn) => test(name, { skip: !running && 'Set LOCALPOD_TEST_DATABASE_URL' }, fn);

dbTest('concurrent manual and digest generation cannot double-spend the same monthly allowance or top-up', async () => {
  const fixture = await makeOrg(100, 49_990);
  let arrivals = 0;
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  ttsHandler = async () => {
    if (++arrivals === 2) release();
    await Promise.race([barrier, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Both renders must pass the preflight')), 3000);
      timer.unref();
    })]);
    return Response.json({ audio_base64: 'AAECAw==' });
  };
  const beforeUploadCount = stored.size;
  let results;
  try {
    results = await Promise.allSettled([
      generateDraftEpisode({ ...fixture, articleText }),
      generateDigestEpisode({ ...fixture, segments: [{ text: articleText }] }),
    ]);
  } finally {
    ttsHandler = async () => Response.json({ audio_base64: 'AAECAw==' });
  }
  const [success] = results.filter(r => r.status === 'fulfilled');
  const failures = results.filter(r => r.status === 'rejected');
  assert.ok(success);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].reason.code, 'character_limit_exceeded');
  assert.equal(await currentBalance(fixture.org), 100 - (success.value.characterCount - 10));
  assert.equal(await prisma.episode.count({ where: { showId: fixture.show.id } }), 2);
  assert.equal(stored.size, beforeUploadCount + 1, 'The rejected draft does not leave audio in storage');
});

dbTest('monthly allowance is used first and a failed upload spends nothing', async () => {
  const fixture = await makeOrg(1000, 49_990);
  failUpload = true;
  try {
    await assert.rejects(generateDraftEpisode({ ...fixture, articleText }), { code: 'storage_failed' });
  } finally {
    failUpload = false;
  }
  assert.equal(await currentBalance(fixture.org), 1000);
  assert.equal(await prisma.episode.count({ where: { showId: fixture.show.id } }), 1);
  const created = await generateDraftEpisode({ ...fixture, articleText });
  assert.equal(await currentBalance(fixture.org), 1000 - (created.characterCount - 10));
});

dbTest('unpaid Checkout is pending; paid replay grants once; status is private to the purchasing org', async () => {
  const buyer = await makeOrg(7);
  const other = await makeOrg(0);
  const buy = await nativeFetch(base + '/billing/buy-credits', {
    method: 'POST',
    headers: { ...buyer.auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pack: '25k' }),
  });
  assert.equal(buy.status, 200);
  assert.match(lastCheckout.success_url, /session_id=\{CHECKOUT_SESSION_ID\}/);
  assert.deepEqual(lastCheckout.line_items, [{ price: 'price_test_fixture', quantity: 1 }]);
  const session = {
    id: 'cs_test_guardrailsfixture0123456789',
    mode: 'payment',
    payment_status: 'unpaid',
    amount_total: 1500,
    currency: 'usd',
    metadata: lastCheckout.metadata,
  };
  const webhook = (type, obj) => nativeFetch(base + '/webhooks/stripe', signed({ type, data: { object: obj } }));
  const status = async (id, auth) => {
    const res = await nativeFetch(base + '/billing/credit-purchases/' + id, { headers: auth });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return res.json();
  };
  assert.equal((await webhook('checkout.session.completed', session)).status, 200);
  assert.deepEqual(await status(session.id, buyer.auth), { status: 'pending' });
  assert.equal(await currentBalance(buyer.org), 7);

  const paid = { ...session, payment_status: 'paid' };
  const responses = await Promise.all([
    webhook('checkout.session.async_payment_succeeded', paid),
    webhook('checkout.session.completed', paid),
  ]);
  assert.deepEqual(responses.map(r => r.status), [200, 200]);
  assert.deepEqual(await status(session.id, buyer.auth), {
    status: 'fulfilled', characters: 25000, creditBalance: 25007,
  });
  assert.deepEqual(await status(session.id, other.auth), { status: 'pending' });
  assert.equal((await nativeFetch(base + '/billing/credit-purchases/' + session.id)).status, 401);
  assert.equal(await prisma.creditPurchase.count({ where: { stripeSessionId: session.id } }), 1);
  assert.equal(notifications.length, 1);
});
