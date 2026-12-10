#!/usr/bin/env node
'use strict';

// Weekly raid reset instants (npm run test:raids). UTC only: daylight saving must not move them.
const assert = require('node:assert/strict');
const { raidsFor, nextWeeklyReset, WEEK_MS } = require('../src/raids');

let n = 0;
const test = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

const at = (iso) => Date.parse(iso);
const local = (ms, timeZone) => {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get('weekday')} ${get('hour')}:${get('minute')}`;
};
const DEC9 = at('2026-12-09T23:00:00.000Z');
const DEC10 = at('2026-12-10T22:00:00.000Z'); // Thursday, the day after raids opened

test('the three launch raids still open together on Dec 9, 2026 at 23:00 UTC', () => {
  for (const region of ['us', 'eu']) {
    const raids = raidsFor(region);
    assert.deepEqual(raids.map((r) => r.name), ['The Barrow Deeps', 'Hyjal Summit', "Onyxia's Lair"]);
    assert.deepEqual(raids.map((r) => r.size), [10, 20, 40]);
    assert.ok(raids.every((r) => r.at === DEC9), region);
  }
  // Before that instant the opening countdown still has something to count.
  assert.ok(raidsFor('us').every((r) => r.at > at('2026-12-02T17:00:00.000Z')));
});

test('the first US reset after raids opened is Tuesday Dec 15, 2026 at 15:00 UTC', () => {
  assert.equal(new Date(DEC10).getUTCDay(), 4);
  const reset = nextWeeklyReset('us', DEC10);
  assert.equal(new Date(reset).toISOString(), '2026-12-15T15:00:00.000Z');
  assert.equal(new Date(reset).getUTCDay(), 2);
  // 7:00 AM PST is 15:00 UTC. Shown in Pacific time it stays 7:00 AM, not 8:00.
  assert.equal(local(reset, 'America/Los_Angeles'), 'Tue 07:00');
});

test('Europe resets Wednesday 04:00 UTC, which is 5:00 AM CET', () => {
  const reset = nextWeeklyReset('eu', DEC10);
  assert.equal(new Date(reset).toISOString(), '2026-12-16T04:00:00.000Z');
  assert.equal(new Date(reset).getUTCDay(), 3);
  assert.equal(local(reset, 'Europe/Berlin'), 'Wed 05:00');
});

test('Korea and Taiwan reset Thursday morning, one shared UTC instant', () => {
  const kr = nextWeeklyReset('kr', DEC10);
  const tw = nextWeeklyReset('tw', DEC10);
  assert.equal(new Date(kr).toISOString(), '2026-12-16T23:00:00.000Z');
  assert.equal(tw, kr);
  assert.equal(local(kr, 'Asia/Seoul'), 'Thu 08:00');
  assert.equal(local(tw, 'Asia/Taipei'), 'Thu 07:00');
});

test('daylight saving does not move the UTC instant', () => {
  // Monday in July, during PDT (UTC-7) and CEST (UTC+2). 7:00 AM Pacific would be 14:00 UTC
  // in summer; the published winter instant stays at 15:00 UTC.
  const monday = at('2026-07-06T16:00:00.000Z');
  assert.equal(new Date(monday).getUTCDay(), 1);
  assert.equal(new Date(nextWeeklyReset('us', monday)).toISOString(), '2026-07-07T15:00:00.000Z');
  const tuesday = at('2026-07-07T12:00:00.000Z');
  assert.equal(new Date(nextWeeklyReset('eu', tuesday)).toISOString(), '2026-07-08T04:00:00.000Z');
  assert.equal(new Date(nextWeeklyReset('kr', tuesday)).toISOString(), '2026-07-08T23:00:00.000Z');
});

test('the reset rolls to the next week once the instant has passed, and unknown regions use the US time', () => {
  const reset = at('2026-12-15T15:00:00.000Z');
  assert.equal(nextWeeklyReset('us', reset - 1), reset);
  assert.equal(nextWeeklyReset('us', reset), reset + WEEK_MS);
  assert.equal(new Date(nextWeeklyReset('us', reset)).toISOString(), '2026-12-22T15:00:00.000Z');
  assert.equal(nextWeeklyReset('xx', DEC10), nextWeeklyReset('us', DEC10));
  // Still defined well after the old "hide three days after opening" window.
  const later = nextWeeklyReset('us', at('2026-12-20T00:00:00.000Z'));
  assert.ok(later > at('2026-12-20T00:00:00.000Z'));
  assert.equal(new Date(later).toISOString(), '2026-12-22T15:00:00.000Z');
});

console.log(`${n} groups passed`);
