// Checks: a NOTAM that can't be read never makes a field look clear. An "AD CLSD" with a number in an unexpected form, and one with no text at all,
//   go through the real relay code and the page's reader; the airfield's card must say the NOTAMs are incomplete and never "No NOTAMs". A field with
//   truly none still says "No NOTAMs". A region-wide NOTAM shows on the card of the field it was sent for.
// Expected values: the safety rule at the top of src/modules/sof/notams.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWxHandler } from '../../../relay/wx.js';
import { readNotamReply, notamsFor } from '../../../src/modules/sof/notams.js';

const NOW = Date.UTC(2026, 11, 27, 15, 0);

test('a NOTAM that cannot be read shows as incomplete, never as "No NOTAMs"', async () => {
  const notam = (location, raw) => ({ type: 'notam', location, startValidity: '2026-12-27T12:00:00', endValidity: null, text: raw === null ? 'not JSON' : JSON.stringify({ raw }) });
  const upstream = { data: [notam('CYMJ', '(26-1234 NOTAMN\nE) AD CLSD)'), notam('CYQR', null)] };
  const relay = createWxHandler({ fetch: async () => new Response(JSON.stringify(upstream)), now: () => NOW });
  const reply = await relay(new Request('https://relay.test/notam?sites=CYMJ,CYQR,CYYN'));
  const answer = readNotamReply(await reply.text(), { now: NOW });
  const card = (icao) => notamsFor({ relay: true, failed: false, lastGood: { ...answer, receivedAt: NOW } }, icao, NOW);

  for (const icao of ['CYMJ', 'CYQR']) {
    assert.match(card(icao).words, /incomplete/i, icao);
    assert.equal(card(icao).chip?.level, 'unknown', `${icao}: the row is marked too`);
  }
  assert.equal(card('CYYN').words, 'No NOTAMs');
});

test('a region-wide NOTAM is listed on the airfield card, not counted as unreadable', async () => {
  // NAV CANADA's shape on 31 Dec 2026: no location, and the field asked about in position.pointReference.
  const raw = '(M0001/26 NOTAMN\nA) CZWG B) 2612271200 C) 2701222000\nE) UNMANNED ACFT NEAR THE BORDER)';
  const upstream = { data: [{ type: 'notam', location: null, position: { pointReference: 'CYMJ', radialDistance: 0 }, startValidity: '2026-12-27T12:00:00', endValidity: null, text: JSON.stringify({ raw }) }] };
  const relay = createWxHandler({ fetch: async () => new Response(JSON.stringify(upstream)), now: () => NOW });
  const answer = readNotamReply(await (await relay(new Request('https://relay.test/notam?sites=CYMJ,CYQR'))).text(), { now: NOW });
  const card = (icao) => notamsFor({ relay: true, failed: false, lastGood: { ...answer, receivedAt: NOW } }, icao, NOW);
  assert.deepEqual(card('CYMJ').list.map((n) => n.body), ['UNMANNED ACFT NEAR THE BORDER']);
  assert.ok(!card('CYMJ').incomplete);
  assert.equal(card('CYQR').words, 'No NOTAMs');
});
