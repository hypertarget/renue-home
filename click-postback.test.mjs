import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost, onRequestGet } from './functions/api/submit.js';

// No live calls. Every upstream request is intercepted by a scoped mock.
// The address below has the shape Twyne shows for a click campaign's HTTPS Postback URL.
// The campaign number and token are FIXTURES. The real address is configuration, never code.
const TEMPLATE = 'https://htm.api.twyne.io/lo/conversion?cid=000&clickid={clickid}&amount={amount}&subid={leadid}&token=FIXTURE';
const LEAD_URL = 'https://htm.api.twyne.io/lead/submit';
const MULTI = ['https://htm.api.twyne.io/multi/ping', 'https://htm.api.twyne.io/multi/post'];
const GEO = 'https://api.zippopotam.us/us/20001';
const TRACKED = 'https://renuehome.com/bathroom?subid1=142&subid2=120253740286390114&subid3=120253740001360114&externalid=6348416&utm_source=twyne&=';

const lead = {
  first: 'Fixture', last: 'Only', email: 'fixture@example.com', phone: '2022347890',
  zip: '20001', owner: 'Own', vertical: 'bathroom', consent: true,
  xxTrustedFormCertUrl: 'https://example.com/fixture-cert', universal_leadid: 'fixture-id',
  sessionLength: 45, pageUrl: TRACKED,
};
const multiLead = {
  ...lead, owner: 'Yes, I own the home', project: 'Tub-to-shower conversion', credit: 'Good',
  address: '123 Fixture Street', city: 'Washington', state: 'DC', consentText: 'Fixture consent text',
};
const accepted = { status: 'Accepted', leadid: 'fixture-twyne-id', publisher_payout: '42.50' };
const pingAccepted = { status: 'Accepted', pingid: 'fixture-ping', price: 999, bids: [{ bidid: '456', bid: 60 }] };
const postAccepted = { status: 'Accepted', pingid: 'fixture-ping', price: '60.00' };

// Runs one submission. Returns the JSON answer, the lead posts and the postback calls, in order.
async function run(t, { body = accepted, input = {}, env = {}, headers = {}, multi = false, post = postAccepted, postback } = {}) {
  const order = [], postbacks = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const u = String(url);
    if (u === LEAD_URL) { order.push('lead'); return new Response(JSON.stringify(body)); }
    if (MULTI.includes(u)) { order.push(u.endsWith('/ping') ? 'ping' : 'post'); return new Response(JSON.stringify(u.endsWith('/ping') ? pingAccepted : post)); }
    if (u === GEO) return new Response(JSON.stringify({ places: [{ 'place name': 'Washington', 'state abbreviation': 'DC' }] }));
    order.push('postback');
    postbacks.push({ url: u, method: init.method, redirect: init.redirect, signal: init.signal, hasBody: init.body != null });
    if (postback) return postback(u, init);
    return new Response('ok');
  });
  const request = new Request('https://renuehome.com/api/submit', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1', 'User-Agent': 'FixtureAgent', ...headers },
    body: JSON.stringify({ ...(multi ? multiLead : lead), ...input }),
  });
  const response = await onRequestPost({ request, env: { ...(multi ? { RNH_BATHROOM_ROUTE: 'multi556' } : {}), ...env } });
  return { result: await response.json(), status: response.status, order, postbacks };
}
const on = { TWYNE_CLICK_POSTBACK_URL: TEMPLATE };

test('switched off by default: a sold tracked lead makes no extra call and the answer is otherwise unchanged', async t => {
  const off = await run(t);
  assert.deepEqual(off.order, ['lead']);
  assert.deepEqual(off.result.clickPostback, { attempted: false, reason: 'not-configured' });
  assert.deepEqual(off.result.outcome, { status: 'accepted', test: false, conversion_eligible: true, value: 42.5, transaction_id: 'fixture-twyne-id' });
});

test('sold tracked lead reports the click once, after the lead post, with click ID, payout and lead ID', async t => {
  const { result, order, postbacks } = await run(t, { env: on });
  assert.deepEqual(order, ['lead', 'postback']);
  assert.equal(postbacks.length, 1);
  assert.equal(postbacks[0].url, 'https://htm.api.twyne.io/lo/conversion?cid=000&clickid=6348416&amount=42.5&subid=fixture-twyne-id&token=FIXTURE');
  assert.equal(postbacks[0].method, 'GET');
  assert.equal(postbacks[0].redirect, 'manual');
  assert.equal(postbacks[0].hasBody, false);
  assert.ok(postbacks[0].signal instanceof AbortSignal);
  assert.deepEqual(result.clickPostback, { attempted: true, httpStatus: 200 });
});

test('turning it on changes nothing else in the answer', async t => {
  const a = await run(t);
  t.mock.restoreAll();
  const b = await run(t, { env: on });
  for (const key of ['ok', 'callNumber', 'value', 'transaction_id', 'outcome', 'twyne']) assert.deepEqual(b.result[key], a.result[key], key);
  assert.deepEqual(Object.keys(b.result).sort(), Object.keys(a.result).sort());
});

test('multi-buyer route: sold lead reports the final payout, never the ping price', async t => {
  const { result, order, postbacks } = await run(t, { multi: true, env: on });
  assert.deepEqual(order, ['ping', 'post', 'postback']);
  assert.equal(postbacks[0].url, 'https://htm.api.twyne.io/lo/conversion?cid=000&clickid=6348416&amount=60&subid=fixture-ping&token=FIXTURE');
  assert.equal(result.outcome.value, 60);
  assert.deepEqual(result.clickPostback, { attempted: true, httpStatus: 200 });
});

test('clickid is preferred over externalid when both are present', async t => {
  const { postbacks } = await run(t, { env: on, input: { pageUrl: 'https://renuehome.com/bathroom?externalid=1111111&clickid=2222222' } });
  assert.match(postbacks[0].url, /clickid=2222222&/);
});

for (const [name, options] of [
  ['rejected', { body: { ...accepted, status: 'Rejected' } }],
  ['queued', { body: { ...accepted, status: 'Queued' } }],
  ['accepted with no payout', { body: { status: 'Accepted', leadid: 'fixture-twyne-id' } }],
  ['accepted with zero payout', { body: { ...accepted, publisher_payout: 0 } }],
  ['accepted with no lead ID', { body: { status: 'Accepted', publisher_payout: '42.50' } }],
  ['test flag in the response', { body: { ...accepted, isTest: 'Y' } }],
  ['request marked as a test', { input: { istest: true } }],
  ['environment test mode', { env: { TWYNE_TEST: 'true' } }],
  ['diagnostic header', { headers: { 'x-rnh-test': '1' } }],
  ['renter (never posted)', { input: { owner: 'No, I rent' } }],
  ['missing TrustedForm (never posted)', { input: { xxTrustedFormCertUrl: '' } }],
  ['multi-buyer final post rejected', { multi: true, post: { status: 'Rejected', pingid: 'fixture-ping' } }],
  ['multi-buyer accepted without a payout', { multi: true, post: { status: 'Accepted', pingid: 'fixture-ping' } }],
]) {
  test('no postback when the lead is not sold: ' + name, async t => {
    const { result, postbacks } = await run(t, { ...options, env: { ...on, ...(options.env || {}) } });
    assert.equal(postbacks.length, 0);
    assert.equal(result.outcome.conversion_eligible, false);
    assert.deepEqual(result.clickPostback, { attempted: false, reason: 'not-sold' });
  });
}

for (const [name, pageUrl] of [
  ['organic visit', 'https://renuehome.com/bathroom?utm_source=google&utm_medium=organic'],
  ['Google Ads click', 'https://renuehome.com/shower-options?gclid=fixture-click'],
  ['this site\'s own external ID', 'https://renuehome.com/bathroom?externalid=rh-8055bdae-0ece-41f7-9da7-a76c17d4d60d'],
  ['unfilled macro', 'https://renuehome.com/bathroom?externalid=%7Bexternalid_value%7D'],
  ['letters mixed in', 'https://renuehome.com/bathroom?externalid=63484a16'],
  ['too short', 'https://renuehome.com/bathroom?externalid=123'],
  ['too long', 'https://renuehome.com/bathroom?externalid=1234567890123456'],
  ['negative number', 'https://renuehome.com/bathroom?externalid=-6348416'],
  ['empty page URL', ''],
  ['unparseable page URL', 'not a url'],
]) {
  test('no postback without a numeric Twyne click ID: ' + name, async t => {
    const { result, postbacks } = await run(t, { env: on, input: { pageUrl } });
    assert.equal(postbacks.length, 0);
    assert.equal(result.outcome.conversion_eligible, true);
    assert.deepEqual(result.clickPostback, { attempted: false, reason: 'no-click-id' });
  });
}

for (const [name, template] of [
  ['plain http', 'http://htm.api.twyne.io/lo/conversion?clickid={clickid}'],
  ['Twyne payout macro pasted as-is', 'https://htm.api.twyne.io/lo/conversion?clickid={clickid}&amount={amount}&payout={payout}'],
  ['Twyne subid macro pasted as-is', 'https://htm.api.twyne.io/lo/conversion?clickid={clickid}&subid={subid}'],
  ['stray brace', 'https://htm.api.twyne.io/lo/conversion?clickid={clickid}&x=}'],
  ['another host', 'https://example.com/collect?click={clickid}'],
  ['look-alike suffix', 'https://nottwyne.io/c?click={clickid}'],
  ['look-alike prefix', 'https://twyne.io.example.com/c?click={clickid}'],
  ['credentials trick', 'https://htm.api.twyne.io@example.com/c?click={clickid}'],
  ['no click token', 'https://htm.api.twyne.io/lo/conversion?amount={amount}'],
  ['not a URL', 'conversion {clickid}'],
]) {
  test('no postback when the configured address is not an https twyne.io URL with a click token: ' + name, async t => {
    const { result, postbacks } = await run(t, { env: { TWYNE_CLICK_POSTBACK_URL: template } });
    assert.equal(postbacks.length, 0);
    assert.deepEqual(result.clickPostback, { attempted: false, reason: 'bad-template' });
    assert.equal(result.outcome.conversion_eligible, true);
  });
}

test('values are URL-encoded and the payout parameter is never sent', async t => {
  const { postbacks } = await run(t, { env: on, body: { ...accepted, leadid: 'a b&c=d' } });
  assert.equal(postbacks.length, 1);
  const u = new URL(postbacks[0].url);
  assert.equal(u.searchParams.get('clickid'), '6348416');
  assert.equal(u.searchParams.get('amount'), '42.5');
  assert.equal(u.searchParams.get('subid'), 'a b&c=d');
  assert.equal(u.searchParams.has('payout'), false);
});

for (const [name, postback, expected] of [
  ['server error', () => new Response('nope', { status: 500 }), { attempted: true, httpStatus: 500 }],
  ['redirect is not followed', () => new Response(null, { status: 302, headers: { Location: 'https://example.com/' } }), { attempted: true, httpStatus: 302 }],
  ['network failure', () => { throw new Error('mock network failure'); }, { attempted: true, error: 'unavailable' }],
]) {
  test('a failed postback never changes what the visitor gets: ' + name, async t => {
    const { result, status, postbacks } = await run(t, { env: on, postback });
    assert.equal(status, 200);
    assert.equal(result.ok, true);
    assert.equal(postbacks.length, 1, 'exactly one attempt, no retry');
    assert.deepEqual(result.clickPostback, expected);
    assert.deepEqual(result.outcome, { status: 'accepted', test: false, conversion_eligible: true, value: 42.5, transaction_id: 'fixture-twyne-id' });
  });
}

test('a postback that hangs is cut off after four seconds and reported as a timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reached;
  const waiting = new Promise(resolve => { reached = resolve; });
  const pending = run(t, {
    env: on,
    postback: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      reached();
    }),
  });
  await waiting;
  t.mock.timers.tick(3999);
  t.mock.timers.tick(1);
  const { result, postbacks } = await pending;
  assert.equal(postbacks.length, 1);
  assert.deepEqual(result.clickPostback, { attempted: true, error: 'timeout' });
  assert.equal(result.outcome.conversion_eligible, true);
});

test('the answer carries no click ID, no address and no personal details about the postback', async t => {
  const { result } = await run(t, { env: on });
  assert.deepEqual(Object.keys(result.clickPostback).sort(), ['attempted', 'httpStatus']);
  assert.equal(JSON.stringify(result.clickPostback).includes('6348416'), false);
  assert.equal(JSON.stringify(result).includes('FIXTURE'), false);
});

test('status endpoint reports on or off and never echoes the address', async () => {
  const read = async env => (await (await onRequestGet({ env })).json());
  assert.equal((await read(undefined)).clickPostback, 'off');
  assert.equal((await read({})).clickPostback, 'off');
  assert.equal((await read({ TWYNE_CLICK_POSTBACK_URL: 'https://example.com/?c={clickid}' })).clickPostback, 'off');
  const live = await read(on);
  assert.equal(live.clickPostback, 'on');
  assert.equal(JSON.stringify(live).includes('lo/conversion'), false);
  assert.equal(JSON.stringify(live).includes('FIXTURE'), false);
  assert.equal(live.bathroomRoute, 'ws554');
  assert.equal(live.testMode, false);
});
