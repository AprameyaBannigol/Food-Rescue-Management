// Lab 7 security tests. Each test states the SECURE behaviour; on the original
// code they fail and the failure message is the validation evidence for Part A.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

before(async () => {
  await h.resetDb();
});
beforeEach(async () => {
  await h.resetDb();
});
after(async () => {
  await h.closeAll();
});

// Donor posts, NGO claims, volunteer accepts. Returns everyone plus the delivery id.
async function assignedDelivery() {
  const adm = await h.admin();
  const donor = await h.makeDonor(adm);
  const ngo = await h.makeNgo(adm, h.north(2), { orgName: 'Near NGO' });
  const vol = await h.makeVolunteer(adm, h.north(0.5));
  const post = await donor.api.post('/api/listings').send(h.listingBody());
  assert.equal(post.status, 201, JSON.stringify(post.body));
  const claim = await ngo.api.post(`/api/listings/${post.body.listing.id}/claim`).send({ servings: 30 });
  assert.equal(claim.status, 201, JSON.stringify(claim.body));
  const deliveryId = claim.body.delivery.id;
  const offers = await vol.api.get('/api/offers/mine');
  const accept = await vol.api.post(`/api/offers/${offers.body.offers[0].id}/accept`);
  assert.equal(accept.status, 200, JSON.stringify(accept.body));
  return { adm, donor, ngo, vol, listingId: post.body.listing.id, deliveryId };
}

async function pickUp(ctx) {
  const d = await ctx.donor.api.get(`/api/deliveries/${ctx.deliveryId}`);
  const r = await ctx.vol.api
    .post(`/api/deliveries/${ctx.deliveryId}/pickup`)
    .send({ code: d.body.delivery.pickupCode, photoUrl: 'https://example.com/p.jpg' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}

test('SEC-1 V1(a): an NGO account that is not verified cannot open listing details (donor address)', async () => {
  const adm = await h.admin();
  const donor = await h.makeDonor(adm);
  const post = await donor.api.post('/api/listings').send(h.listingBody());
  assert.equal(post.status, 201);

  // Registers as an NGO but is never verified by an admin.
  const pending = await h.login(h.nextPhone(), 'ngo', 'Unverified NGO');
  const r = await h.api(pending.token).get(`/api/listings/${post.body.listing.id}`);
  assert.equal(
    r.status,
    403,
    `pending NGO got ${r.status}; donor address exposed: ${JSON.stringify(r.body.listing?.donor?.address)}`,
  );
});

test('SEC-2 V1(a): a verified NGO can still open an open listing (regression)', async () => {
  const adm = await h.admin();
  const donor = await h.makeDonor(adm);
  const ngo = await h.makeNgo(adm, h.north(2));
  const post = await donor.api.post('/api/listings').send(h.listingBody());
  const r = await ngo.api.get(`/api/listings/${post.body.listing.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.listing.id, post.body.listing.id);
});

test('SEC-3 V1(b): a volunteer cannot rate their own delivery', async () => {
  const ctx = await assignedDelivery();
  await pickUp(ctx);
  const n = await ctx.ngo.api.get(`/api/deliveries/${ctx.deliveryId}`);
  await ctx.vol.api
    .post(`/api/deliveries/${ctx.deliveryId}/drop`)
    .send({ code: n.body.delivery.dropCode, photoUrl: 'https://example.com/d.jpg' });
  const conf = await ctx.ngo.api.post(`/api/deliveries/${ctx.deliveryId}/confirm`).send({ rating: 2, foodOk: true });
  assert.equal(conf.status, 200, JSON.stringify(conf.body));

  const self = await ctx.vol.api.post(`/api/deliveries/${ctx.deliveryId}/feedback`).send({ rating: 5, foodOk: true });
  const v = await h.prisma.volunteer.findUnique({ where: { userId: ctx.vol.user.id } });
  assert.equal(self.status, 403, `volunteer self-rating returned ${self.status}; volunteer rating is now ${v.rating}`);
  assert.equal(v.rating, 2);
});

test('SEC-4 V1(b): each party can leave feedback on a delivery only once', async () => {
  const ctx = await assignedDelivery();
  await pickUp(ctx);
  const n = await ctx.ngo.api.get(`/api/deliveries/${ctx.deliveryId}`);
  await ctx.vol.api
    .post(`/api/deliveries/${ctx.deliveryId}/drop`)
    .send({ code: n.body.delivery.dropCode, photoUrl: 'https://example.com/d.jpg' });

  const first = await ctx.donor.api.post(`/api/deliveries/${ctx.deliveryId}/feedback`).send({ rating: 4, foodOk: true });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const again = await ctx.donor.api.post(`/api/deliveries/${ctx.deliveryId}/feedback`).send({ rating: 1, foodOk: true });
  const count = await h.prisma.feedback.count({ where: { deliveryId: ctx.deliveryId, fromUserId: ctx.donor.user.id } });
  assert.equal(again.status, 409, `second feedback returned ${again.status}; donor now has ${count} feedback rows`);
  assert.equal(count, 1);
});

test('SEC-4b V1(b): repeating the NGO confirm call does not add extra "food not OK" feedback', async () => {
  const ctx = await assignedDelivery();
  await pickUp(ctx);
  const n = await ctx.ngo.api.get(`/api/deliveries/${ctx.deliveryId}`);
  await ctx.vol.api
    .post(`/api/deliveries/${ctx.deliveryId}/drop`)
    .send({ code: n.body.delivery.dropCode, photoUrl: 'https://example.com/d.jpg' });
  const first = await ctx.ngo.api.post(`/api/deliveries/${ctx.deliveryId}/confirm`).send({ rating: 3, foodOk: true });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  for (let i = 0; i < 3; i += 1) {
    const again = await ctx.ngo.api.post(`/api/deliveries/${ctx.deliveryId}/confirm`).send({ rating: 1, foodOk: false });
    assert.equal(again.status, 409);
  }
  const notOk = await h.prisma.feedback.count({ where: { deliveryId: ctx.deliveryId, foodOk: false } });
  assert.equal(notOk, 0, `repeated confirm calls stored ${notOk} "food not OK" rows against the donor`);
});

test('SEC-5 V4: the 4-digit drop code cannot be brute-forced by the volunteer', async () => {
  const ctx = await assignedDelivery();
  await pickUp(ctx);

  let attempts = 0;
  let last;
  for (let c = 0; c < 10000; c += 1) {
    attempts += 1;
    last = await ctx.vol.api
      .post(`/api/deliveries/${ctx.deliveryId}/drop`)
      .send({ code: String(c).padStart(4, '0'), photoUrl: 'https://example.com/d.jpg' });
    if (last.status !== 400) break;
  }
  const d = await h.prisma.delivery.findUnique({ where: { id: ctx.deliveryId } });
  assert.equal(
    last.status,
    429,
    `drop code guessed after ${attempts} attempts (HTTP ${last.status}); delivery status is now "${d.status}" without the NGO`,
  );
  assert.ok(attempts <= 6, `lockout came after ${attempts} attempts`);
  assert.equal(d.status, 'picked_up');
});

test('SEC-6 V4: after the lockout even the right pickup code is refused, and admins are alerted', async () => {
  const ctx = await assignedDelivery();
  const d = await ctx.donor.api.get(`/api/deliveries/${ctx.deliveryId}`);
  const right = d.body.delivery.pickupCode;
  const wrong = String((Number(right) + 1) % 10000).padStart(4, '0');
  for (let i = 0; i < 5; i += 1) {
    const r = await ctx.vol.api.post(`/api/deliveries/${ctx.deliveryId}/pickup`).send({ code: wrong, photoUrl: 'https://example.com/p.jpg' });
    assert.equal(r.status, 400);
  }
  const r = await ctx.vol.api.post(`/api/deliveries/${ctx.deliveryId}/pickup`).send({ code: right, photoUrl: 'https://example.com/p.jpg' });
  assert.equal(r.status, 429, `6th attempt with the right code returned ${r.status}`);
  const issue = await h.prisma.issue.findFirst({ where: { deliveryId: ctx.deliveryId, type: 'safety' } });
  assert.ok(issue, 'no safety issue was opened for the admins about the lockout');
});

test('SEC-7 V4: a volunteer who mistypes once can still hand over with the right code (regression)', async () => {
  const ctx = await assignedDelivery();
  const d = await ctx.donor.api.get(`/api/deliveries/${ctx.deliveryId}`);
  const right = d.body.delivery.pickupCode;
  const wrong = String((Number(right) + 1) % 10000).padStart(4, '0');
  const bad = await ctx.vol.api.post(`/api/deliveries/${ctx.deliveryId}/pickup`).send({ code: wrong, photoUrl: 'https://example.com/p.jpg' });
  assert.equal(bad.status, 400);
  const ok = await ctx.vol.api.post(`/api/deliveries/${ctx.deliveryId}/pickup`).send({ code: right, photoUrl: 'https://example.com/p.jpg' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test('SEC-8 V5: SQL-like input in a listing title is stored as text and does not change other rows', async () => {
  const adm = await h.admin();
  const donor = await h.makeDonor(adm);
  const ngo = await h.makeNgo(adm, h.north(2));
  const payload = "Rice'); DELETE FROM listings; --";
  const a = await donor.api.post('/api/listings').send(h.listingBody({ title: 'Chapati and sabzi' }));
  const b = await donor.api.post('/api/listings').send(h.listingBody({ title: payload }));
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.equal(await h.prisma.listing.count(), 2);
  const stored = await h.prisma.listing.findUnique({ where: { id: b.body.listing.id } });
  assert.equal(stored.title, payload);
  const feed = await ngo.api.get('/api/listings/feed');
  assert.equal(feed.status, 200);
  assert.equal(feed.body.listings.length, 2);
});
