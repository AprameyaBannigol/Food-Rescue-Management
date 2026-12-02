// Lab 4: tests for claimListing(), one per TDR case CL-1 to CL-20.
// Written from the TDR (expected results come from rules R1-R13), after the IR.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./helpers');
const { claimListing } = require('../src/services/claimFlow');
const { runListingWave } = require('../src/services/listingFlow');
const { AppError } = require('../src/lib/errors');
const { istMinuteOfDay } = require('../src/lib/time');

const noSchedule = async () => {};
before(async () => h.resetDb());
beforeEach(async () => h.resetDb());
after(async () => h.closeAll());

// Base input (TDR section 4): verified NGO ~2 km away (h.north(2) is 1.99 km on WGS84), capacity 300, offered in wave 1;
// 40-serving veg hot listing cooked 30 min ago.
async function base({ ngoAt = h.north(2), ngoExtra = {}, listing = {} } = {}) {
  const adm = await h.admin();
  const donor = await h.makeDonor(adm);
  const ngo = await h.makeNgo(adm, ngoAt, { orgName: 'Demo Community Kitchen', dailyCapacity: 300, ...ngoExtra });
  const post = await donor.api.post('/api/listings').send(h.listingBody({ title: 'Veg pulao and dal', totalServings: 40, ...listing }));
  if (post.status !== 201) throw new Error(`post ${post.status} ${JSON.stringify(post.body)}`);
  return { adm, donor, ngo, id: post.body.listing.id, user: { id: ngo.user.id } };
}

const isAppError = (status, extra = {}) => (err) => {
  assert.ok(err instanceof AppError, `expected AppError, got ${err?.constructor?.name}: ${err?.message}`);
  assert.equal(err.status, status);
  if (extra.message) assert.match(err.message, extra.message);
  if (extra.reason) assert.equal(err.details?.reason, extra.reason);
  return true;
};

async function counts(listingId) {
  const [claims, deliveries, accepted, listing, claimEvents] = await Promise.all([
    h.prisma.claim.count(),
    h.prisma.delivery.count(),
    h.prisma.offer.count({ where: { listingId, response: 'accepted' } }),
    h.prisma.listing.findUnique({ where: { id: listingId } }),
    h.prisma.statusEvent.count({ where: { entityType: 'claim' } }),
  ]);
  return { claims, deliveries, accepted, remaining: listing?.remainingServings, status: listing?.status, claimEvents };
}

const hhmm = (m) => {
  const x = ((m % 1440) + 1440) % 1440;
  return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
};

test('CL-1 base claim of 30 returns claim, remaining 10, partially_claimed', async () => {
  const b = await base();
  const r = await claimListing(b.id, b.user, { servings: 30 });
  assert.equal(r.claim.servings, 30);
  assert.equal(r.claim.status, 'active');
  assert.equal(r.claim.listingId, b.id);
  assert.equal(r.claim.ngoId, b.ngo.profile.id);
  assert.equal(r.remaining, 10);
  assert.equal(r.status, 'partially_claimed');
  assert.equal((await counts(b.id)).remaining, 10);
});

test('CL-2 delivery is unassigned with 4-digit codes and distance 2.00; NGO response hides pickupCode', async () => {
  const b = await base();
  const res = await b.ngo.api.post(`/api/listings/${b.id}/claim`).send({ servings: 30 });
  assert.equal(res.status, 201);
  assert.equal(res.body.delivery.pickupCode, undefined);
  const d = await h.prisma.delivery.findUnique({ where: { id: res.body.delivery.id } });
  assert.equal(d.status, 'unassigned');
  assert.match(d.pickupCode, /^\d{4}$/);
  assert.match(d.dropCode, /^\d{4}$/);
  assert.ok(Math.abs(Number(d.distanceKm) - 2.0) <= 0.02, `distanceKm ${d.distanceKm}`);
});

test('CL-3 claiming all 40 makes the listing fully_claimed and expires other pending offers', async () => {
  const b = await base();
  const other = await h.makeNgo(b.adm, h.north(3), { orgName: 'Other NGO' });
  await h.prisma.offer.create({ data: { listingId: b.id, recipientUserId: other.user.id, waveNo: 1, score: 0.5, expiresAt: new Date(Date.now() + 600000) } });
  const r = await claimListing(b.id, b.user, { servings: 40 });
  assert.equal(r.remaining, 0);
  assert.equal(r.status, 'fully_claimed');
  const pending = await h.prisma.offer.count({ where: { listingId: b.id, response: 'none' } });
  assert.equal(pending, 0);
  const otherOffer = await h.prisma.offer.findFirst({ where: { listingId: b.id, recipientUserId: other.user.id } });
  assert.equal(otherOffer.response, 'expired');
});

test('CL-4 NGO offer accepted and status events recorded', async () => {
  const b = await base();
  const r = await claimListing(b.id, b.user, { servings: 30 });
  const offer = await h.prisma.offer.findFirst({ where: { listingId: b.id, recipientUserId: b.user.id } });
  assert.equal(offer.response, 'accepted');
  const ev = await h.prisma.statusEvent.findMany({ orderBy: { at: 'asc' } });
  const has = (t, id, from, to) => ev.some((e) => e.entityType === t && e.entityId === id && e.toStatus === to && (from === undefined || e.fromStatus === from));
  assert.ok(has('listing', b.id, 'offered', 'partially_claimed'), 'listing offered -> partially_claimed');
  assert.ok(has('claim', r.claim.id, undefined, 'active'), 'claim active');
  assert.ok(has('delivery', r.delivery.id, undefined, 'unassigned'), 'delivery unassigned');
});

test('CL-5 claimedAt is set by the database at the time of the call', async () => {
  const b = await base();
  const t0 = Date.now() - 1000; // allow 1 s clock skew between Node and Postgres
  const r = await claimListing(b.id, b.user, { servings: 30 });
  const t1 = Date.now() + 1000;
  const at = r.claim.claimedAt.getTime();
  assert.ok(at >= t0 && at <= t1, `claimedAt ${r.claim.claimedAt.toISOString()}`);
});

test('CL-6 NGO not verified -> forbidden 403, nothing saved', async () => {
  const b = await base();
  await h.prisma.ngo.update({ where: { id: b.ngo.profile.id }, data: { verifiedAt: null } });
  const before = await counts(b.id);
  await assert.rejects(claimListing(b.id, b.user, { servings: 30 }), isAppError(403, { message: /NGO profile not verified/ }));
  assert.deepEqual(await counts(b.id), before);
});

test('CL-7 unknown listing id -> notFound 404', async () => {
  const b = await base();
  await assert.rejects(
    claimListing('7d0c1d5e-1111-4a2b-9c3d-123456789abc', b.user, { servings: 30 }),
    isAppError(404, { message: /Listing not found/ }),
  );
});

test('CL-8 cancelled listing -> conflict 409, reason not_open', async () => {
  const b = await base();
  await h.prisma.listing.update({ where: { id: b.id }, data: { status: 'cancelled' } });
  await assert.rejects(claimListing(b.id, b.user, { servings: 30 }), isAppError(409, { reason: 'not_open' }));
});

test('CL-9 veg-only NGO and non-veg listing -> conflict 409, reason veg_only', async () => {
  const b = await base({ ngoExtra: { vegOnly: true }, listing: { foodType: 'non_veg', title: 'Chicken curry' } });
  await assert.rejects(claimListing(b.id, b.user, { servings: 30 }), isAppError(409, { reason: 'veg_only' }));
});

test('CL-10 NGO 9 km away -> out_of_range; 7.9 km away -> claim succeeds', async () => {
  const far = await base({ ngoAt: h.north(9) });
  await assert.rejects(claimListing(far.id, far.user, { servings: 30 }), isAppError(409, { reason: 'out_of_range' }));
  await h.resetDb();
  const near = await base({ ngoAt: h.north(7.9) });
  const r = await claimListing(near.id, near.user, { servings: 30 });
  assert.equal(r.remaining, 10);
});

test('CL-11 NGO closed at arrival time -> conflict 409, reason closed_at_eta', async () => {
  const now = istMinuteOfDay(new Date());
  const b = await base({ ngoExtra: { openFrom: hhmm(now + 120), openTo: hhmm(now + 180) } });
  await assert.rejects(claimListing(b.id, b.user, { servings: 30 }), isAppError(409, { reason: 'closed_at_eta' }));
});

test('CL-12 best before now+35 min -> too_late; now+45 min -> claim succeeds', async () => {
  const b = await base();
  await h.prisma.listing.update({ where: { id: b.id }, data: { bestBefore: new Date(Date.now() + 35 * 60000) } });
  await assert.rejects(claimListing(b.id, b.user, { servings: 30 }), isAppError(409, { reason: 'too_late' }));
  await h.prisma.listing.update({ where: { id: b.id }, data: { bestBefore: new Date(Date.now() + 45 * 60000) } });
  const r = await claimListing(b.id, b.user, { servings: 30 });
  assert.equal(r.status, 'partially_claimed');
});

test('CL-13 NGO without an offer -> not_offered_yet; after the open wave -> claim succeeds', async () => {
  const adm = await h.admin();
  const donor = await h.makeDonor(adm);
  const ngos = [];
  for (let i = 0; i < 9; i++) ngos.push(await h.makeNgo(adm, h.north(0.5 + i * 0.5), { orgName: `NGO ${i}`, dailyCapacity: 300 }));
  const post = await donor.api.post('/api/listings').send(h.listingBody({ totalServings: 40 }));
  const id = post.body.listing.id;
  const last = { id: ngos[8].user.id };
  await assert.rejects(claimListing(id, last, { servings: 5 }), isAppError(409, { reason: 'not_offered_yet' }));
  await runListingWave(id, 2, { schedule: noSchedule }); // next 5: NGO 3..7
  await assert.rejects(claimListing(id, last, { servings: 5 }), isAppError(409, { reason: 'not_offered_yet' }));
  await runListingWave(id, 3, { schedule: noSchedule }); // open wave
  const r = await claimListing(id, last, { servings: 5 });
  assert.equal(r.remaining, 35);
});

test('CL-14 servings 41 of 40 -> conflict 409 "Only 40 servings are left"', async () => {
  const b = await base();
  await assert.rejects(claimListing(b.id, b.user, { servings: 41 }), (err) => {
    isAppError(409, { message: /Only 40 servings are left/ })(err);
    assert.equal(err.details.remaining, 40);
    return true;
  });
});

test('CL-15 capacity 50 with 30 claimed today: 25 -> badRequest 400, 20 -> succeeds', async () => {
  const b = await base({ ngoExtra: { dailyCapacity: 50 } });
  await claimListing(b.id, b.user, { servings: 30 });
  const post2 = await b.donor.api.post('/api/listings').send(h.listingBody({ title: 'Second lot', totalServings: 40 }));
  const id2 = post2.body.listing.id;
  await assert.rejects(claimListing(id2, b.user, { servings: 25 }), isAppError(400, { message: /only 20 more servings today/ }));
  const r = await claimListing(id2, b.user, { servings: 20 });
  assert.equal(r.remaining, 20);
});

test('CL-16 two NGOs claim 30 of 40 at once: exactly one wins, remaining 10', async () => {
  const b = await base();
  const other = await h.makeNgo(b.adm, h.north(1), { orgName: 'NGO B', dailyCapacity: 300 });
  await h.prisma.offer.create({ data: { listingId: b.id, recipientUserId: other.user.id, waveNo: 1, score: 0.5, expiresAt: new Date(Date.now() + 600000) } });
  const results = await Promise.allSettled([
    claimListing(b.id, b.user, { servings: 30 }),
    claimListing(b.id, { id: other.user.id }, { servings: 30 }),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  const failed = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason.status, 409);
  const c = await counts(b.id);
  assert.equal(c.remaining, 10);
  assert.equal(c.claims, 1);
});

test('CL-17 failed claims leave claims, deliveries, offers and remaining unchanged', async () => {
  const b = await base({ ngoExtra: { dailyCapacity: 35 } });
  const before = await counts(b.id);
  await assert.rejects(claimListing(b.id, b.user, { servings: 41 }), isAppError(409)); // CL-14 style
  await assert.rejects(claimListing(b.id, b.user, { servings: 36 }), isAppError(400)); // CL-15 style
  await h.prisma.ngo.update({ where: { id: b.ngo.profile.id }, data: { verifiedAt: null } });
  await assert.rejects(claimListing(b.id, b.user, { servings: 30 }), isAppError(403)); // CL-6 style
  assert.deepEqual(await counts(b.id), before);
});

test('CL-18 invalid servings: route returns 400; service rejects with badRequest', async () => {
  const b = await base();
  for (const servings of [0, -5, 'abc']) {
    const res = await b.ngo.api.post(`/api/listings/${b.id}/claim`).send({ servings });
    assert.equal(res.status, 400, `route servings=${servings}`);
  }
  for (const servings of [0, -5, 2.5, 'abc']) {
    await assert.rejects(claimListing(b.id, b.user, { servings }), isAppError(400), `service servings=${servings}`);
  }
  const c = await counts(b.id);
  assert.equal(c.claims, 0);
  assert.equal(c.remaining, 40);
});

test('CL-19 same NGO claims 20 then 10: two claims, remaining 10', async () => {
  const b = await base();
  await claimListing(b.id, b.user, { servings: 20 });
  const r = await claimListing(b.id, b.user, { servings: 10 });
  assert.equal(r.remaining, 10);
  assert.equal(await h.prisma.claim.count({ where: { listingId: b.id } }), 2);
});

test('CL-20 architecture: AppErrors only, no req/res, one transaction, listing locked before NGO, notify after commit', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/claimFlow.js'), 'utf8');
  const code = src.replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /\breq\b|\bres\.(status|json|send)/);
  assert.doesNotMatch(code, /throw new Error\(/);
  assert.equal(code.match(/\$transaction/g).length, 1);
  assert.ok(code.indexOf('FROM listings') < code.indexOf('FROM ngos'), 'listing row locked before NGO row');
  const txEnd = code.indexOf('});', code.indexOf('$transaction'));
  assert.ok(code.indexOf('notifyUsers(') > txEnd, 'donor notified after commit');
  assert.ok(code.indexOf('startVolunteerMatching(') > txEnd, 'volunteer matching after commit');
});
