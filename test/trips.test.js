import test from 'node:test';
import assert from 'node:assert/strict';
import { planGrouped, planSeparate, defaultRefillEvery, pharmacyMessage, escapeICS, tripsICS, validDate } from '../js/trips.js';
import * as store from '../js/storage.js';

const T = '2026-12-28';
const med = (o = {}) => ({ id: 'a', name: 'Fictional A', strength: '', onHand: 8, perDay: 1, refillUnits: 7, lastTaken: null, ...o });
// Independent calendar and stock simulator: no planner or daysleft helpers.
const dateAt = (t, d) => new Date(Date.parse(t + 'T00:00:00Z') + d * 86400000).toISOString().slice(0, 10);
const pop = mask => mask.toString(2).replace(/0/g, '').length;
function allowed(m, t, days, options) {
  const gap = m.refillEvery ?? Math.max(1, Math.floor(m.refillUnits / m.perDay + 1e-9) - (options.buffer ?? 3));
  let stock = m.onHand, last = -Infinity;
  for (let d = 0; d < options.horizon; d++) {
    const date = dateAt(t, d);
    if (days.has(d)) {
      if ((options.closedWeekdays || []).includes(new Date(date + 'T00:00:00Z').getUTCDay())
        || (options.closedDates || []).includes(date) || (m.earliest && date < m.earliest) && last === -Infinity || d - last < gap) return false;
      stock += m.refillUnits; last = d;
    }
    if (stock < -1e-7) return false;
    if (!(d === 0 && m.lastTaken === t)) stock -= m.perDay;
    if (stock < -1e-7 || stock + 1e-7 < (options.buffer ?? 3) * m.perDay) return false;
  }
  return true;
}
function simulate(plan, meds, t, options) {
  assert.equal(plan.count, plan.trips.length);
  assert.equal(new Set(plan.trips.map(trip => trip.date)).size, plan.count);
  const plannedIds = new Set(plan.medicines.map(m => m.id));
  for (const trip of plan.trips) {
    assert.equal(new Set(trip.meds.map(m => m.id)).size, trip.meds.length);
    assert.ok(trip.meds.every(m => plannedIds.has(m.id)));
    assert.ok(trip.date >= t && trip.date < dateAt(t, options.horizon));
  }
  for (const m of meds.filter(m => plannedIds.has(m.id))) {
    const days = new Set(plan.trips.flatMap(trip => trip.meds.some(x => x.id === m.id) ? [(Date.parse(trip.date) - Date.parse(t)) / 86400000] : []));
    assert.ok(allowed(m, t, days, options), `unsafe schedule for ${m.id}: ${JSON.stringify(plan.trips)}`);
  }
}
// Brute force ALL pickup-day subsets for each medicine, including choices to
// skip an eligible refill. Then enumerate their unions. No greedy assumption.
function brute(meds, t, options) {
  let unions = new Set([0]), separate = 0;
  const rejected = [];
  for (const m of meds) {
    const masks = [];
    if (m.onHand + 1e-7 >= options.buffer * m.perDay) {
      for (let mask = 0; mask < 2 ** options.horizon; mask++) {
        const days = new Set(Array.from({ length: options.horizon }, (_, d) => d).filter(d => mask & (1 << d)));
        if (allowed(m, t, days, options)) masks.push(mask);
      }
    }
    if (!masks.length) { rejected.push(m.id); continue; }
    const fewest = Math.min(...masks.map(pop));
    separate |= Math.max(...masks.filter(mask => pop(mask) === fewest));
    const next = new Set();
    for (const union of unions) for (const mask of masks) next.add(union | mask);
    unions = next;
  }
  return { count: Math.min(...[...unions].map(pop)), separate: pop(separate), rejected };
}
let seed = 0x1a2b3c4d;
const random = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed / 4294967296 * n); };
for (let c = 0; c < 240; c++) {
  const horizon = 2 + random(6), buffer = random(3);
  const t = ['2026-12-28', '2027-03-12', '2027-11-05'][random(3)];
  const options = { horizon, buffer, closedWeekdays: random(2) ? [random(7)] : [], closedDates: random(2) ? [dateAt(t, random(horizon))] : [] };
  const meds = Array.from({ length: 1 + random(3) }, (_, i) => {
    const perDay = [0.25, 0.5, 1 / 3, 1, 1.5, 2][random(6)];
    return med({ id: '' + i, perDay, onHand: (random(10) + random(2) * 0.25) * perDay,
      refillUnits: (1 + random(6) + random(2) * 0.5) * perDay, lastTaken: random(2) ? t : null,
      earliest: random(2) ? dateAt(t, random(horizon + 2)) : undefined,
      refillEvery: random(2) ? 1 + random(5) : undefined });
  });
  test(`minimum trips matches independent brute force: seeded case ${c + 1}`, () => {
    const expected = brute(meds, t, options);
    const grouped = planGrouped(t, meds, options), separate = planSeparate(t, meds, options);
    assert.equal(grouped.count, expected.count, JSON.stringify({ t, meds, options }));
    assert.equal(separate.count, expected.separate);
    assert.deepEqual(grouped.problems.map(p => p.id), expected.rejected);
    assert.deepEqual(separate.problems, grouped.problems);
    simulate(grouped, meds, t, options); simulate(separate, meds, t, options);
  });
}

test('four fictional medicines: computed 3 trips versus 12, with additive refills', () => {
  const meds = [12, 17, 21, 26].map((days, i) => med({ id: '' + i, onHand: days, refillUnits: 30 }));
  const grouped = planGrouped(T, meds), separate = planSeparate(T, meds);
  assert.equal(grouped.count, 3); assert.equal(separate.count, 12);
  assert.deepEqual(grouped.trips.map(t => t.date), ['2027-01-06', '2027-02-05', '2027-03-07']);
  simulate(grouped, meds, T, { horizon: 90, buffer: 3 }); simulate(separate, meds, T, { horizon: 90, buffer: 3 });
});

test('fractional supply is retained, not reset or rounded at each pickup', () => {
  const meds = [med({ perDay: 0.5, onHand: 2.75, refillUnits: 2.25 })];
  const options = { buffer: 1, horizon: 15 };
  const p = planSeparate(T, meds, options);
  assert.deepEqual(p.trips.map(t => t.date), ['2027-01-01', '2027-01-06', '2027-01-10']);
  simulate(p, meds, T, options); simulate(planGrouped(T, meds, options), meds, T, options);
});

test('logged dose today moves the first deadline by exactly one day', () => {
  const a = med({ onHand: 3, refillUnits: 30 });
  assert.equal(planSeparate(T, [a]).trips[0].date, T);
  assert.equal(planSeparate(T, [{ ...a, lastTaken: T }]).trips[0].date, '2026-12-29');
  assert.equal(planSeparate(T, [{ ...a, lastTaken: '2026-12-27' }]).trips[0].date, T);
});

test('floating point whole-day epsilon matches daysleft, including one third', () => {
  const m = med({ onHand: 3, perDay: 1 / 3, refillUnits: 3 });
  assert.equal(planSeparate(T, [m], { buffer: 0, horizon: 10 }).trips[0].date, '2027-01-06');
  assert.equal(defaultRefillEvery(m, 3), 6);
});

test('latest safe deadline is exposed even when no refill is needed in the horizon', () => {
  const p = planGrouped(T, [med({ onHand: 100 })]);
  assert.equal(p.count, 0); assert.equal(p.medicines[0].latestSafe, '2027-04-04');
});

test('closed weekdays and explicit dates are respected in both plans', () => {
  const meds = [med({ onHand: 8, refillUnits: 14 }), med({ id: 'b', onHand: 12, refillUnits: 10 })];
  const options = { buffer: 3, horizon: 45, closedWeekdays: [0, 6], closedDates: ['2027-01-01', '2027-01-11'] };
  for (const planner of [planSeparate, planGrouped]) {
    const p = planner(T, meds, options); assert.equal(p.problems.length, 0); simulate(p, meds, T, options);
  }
  assert.equal(planSeparate(T, meds, options).trips[0].date, '2026-12-31');
});

test('earliest date is only for the next refill; custom interval governs subsequent refills', () => {
  const meds = [med({ onHand: 6, refillUnits: 5, earliest: '2026-12-30', refillEvery: 4 })];
  for (const planner of [planSeparate, planGrouped]) {
    const p = planner(T, meds, { buffer: 1, horizon: 20 });
    assert.equal(p.problems.length, 0); simulate(p, meds, T, { buffer: 1, horizon: 20 });
    assert.ok(p.trips[0].date >= '2026-12-30');
  }
});

test('a future minimum interval may require moving an earlier baseline pickup forward', () => {
  const meds = [med({ onHand: 5, refillUnits: 3, refillEvery: 4 })];
  const options = { buffer: 0, horizon: 10 };
  assert.deepEqual(planSeparate(T, meds, options).trips.map(t => t.date), ['2027-01-01', '2027-01-05']);
  simulate(planGrouped(T, meds, options), meds, T, options);
});

test('already below reserve reports the next open day without inventing a safe plan', () => {
  const options = { buffer: 3, horizon: 1, closedWeekdays: [1, 2], closedDates: ['2026-12-30'] };
  const p = planGrouped(T, [med({ onHand: 0 }), med({ id: 'ok', onHand: 30 })], options);
  assert.equal(p.problems[0].nextOpen, '2026-12-31');
  assert.match(p.problems[0].reason, /Go on the next open day/);
  assert.deepEqual(p.medicines.map(m => m.id), ['ok']); assert.equal(p.count, 0);
});

test('missing refill quantity, late earliest date and invalid daily amount are problems', () => {
  const meds = [med({ id: 'missing', refillUnits: undefined }), med({ id: 'late', earliest: '2027-02-01' }),
    med({ id: 'daily', perDay: 0 }), med({ id: 'ok', refillUnits: 30 })];
  const p = planGrouped(T, meds);
  assert.equal(p.problems.length, 3); assert.match(p.problems[0].reason, /units per refill/);
  assert.match(p.problems[1].reason, /after the supply runs out/); assert.match(p.problems[2].reason, /daily amount/);
  assert.ok(p.trips.every(t => t.meds.every(m => m.id === 'ok')));
});

test('earliest can miss reserve without yet missing zero stock', () => {
  const p = planGrouped(T, [med({ earliest: '2027-01-03' })]);
  assert.match(p.problems[0].reason, /reserve deadline/); assert.equal(p.count, 0);
});

test('all closed days, impossible interval and tiny refills do not produce partial plans', () => {
  for (const planner of [planSeparate, planGrouped]) {
    const closed = planner(T, [med()], { closedWeekdays: [0, 1, 2, 3, 4, 5, 6] });
    assert.equal(closed.count, 0); assert.equal(closed.problems.length, 1);
    const impossible = planner(T, [med({ refillEvery: 15 }), med({ id: 'tiny', refillUnits: 0.01 })]);
    assert.equal(impossible.count, 0); assert.equal(impossible.problems.length, 2);
    const below = planner(T, [med({ onHand: 0 })], { closedWeekdays: [0, 1, 2, 3, 4, 5, 6] });
    assert.equal(below.problems[0].nextOpen, null);
  }
});

test('invalid numeric fields and dates are rejected rather than silently changed', () => {
  const p = planGrouped(T, [med({ id: 'inf', refillUnits: Infinity }), med({ id: 'neg', onHand: -1 }),
    med({ id: 'date', earliest: '2027-02-30' }), med({ id: 'gap', refillEvery: 0 }), med({ id: 'nan', perDay: NaN })]);
  assert.equal(p.problems.length, 5);
  for (const options of [{ buffer: -1 }, { buffer: 0.5 }, { horizon: 0 }, { horizon: 367 }, { closedDates: ['2027-02-30'] }, { closedWeekdays: [7] }]) assert.throws(() => planGrouped(T, [], options));
  assert.throws(() => planGrouped('invalid', [])); assert.throws(() => planGrouped(T, [med(), med()]));
  assert.equal(validDate('2028-02-29'), true); assert.equal(validDate('2027-02-29'), false);
});

test('zero buffer allows pickup before the first uncovered dose; horizon is end exclusive', () => {
  const m = med({ onHand: 0, refillUnits: 2 });
  const p = planGrouped(T, [m], { buffer: 0, horizon: 2 });
  assert.equal(p.count, 1); assert.equal(p.trips[0].date, T);
  simulate(p, [m], T, { buffer: 0, horizon: 2 });
  assert.equal(planGrouped(T, [med({ onHand: 5 })], { buffer: 3, horizon: 2 }).count, 0);
});

test('year end, leap day and both DST boundaries use calendar days in any timezone', () => {
  const prior = process.env.TZ;
  try {
    for (const zone of ['UTC', 'America/New_York', 'Europe/London', 'Asia/Tokyo']) {
      process.env.TZ = zone;
      for (const t of ['2026-12-31', '2027-03-13', '2027-11-06', '2028-02-28']) {
        const meds = [med({ onHand: 4, refillUnits: 2, lastTaken: t })];
        const options = { buffer: 3, horizon: 6 };
        const p = planGrouped(t, meds, options);
        assert.equal(p.trips[0].date, dateAt(t, 2)); simulate(p, meds, t, options);
      }
    }
  } finally { if (prior === undefined) delete process.env.TZ; else process.env.TZ = prior; }
});

test('ICS escapes RFC 5545 text, CR/LF injection and folds UTF-8 at 75 octets', () => {
  assert.equal(escapeICS('a\\b,c;d\r\ne\rf\ng'), 'a\\\\b\\,c\\;d\\ne\\nf\\ng');
  const trip = { date: '2026-12-31', meds: [med({ name: '薬😀'.repeat(30) + '\r\nEND:VEVENT\nBEGIN:VEVENT,;\\', strength: '<b>1 mg</b>' })] };
  const ics = tripsICS([trip], T), unfolded = ics.replace(/\r\n /g, '');
  assert.match(ics, /DTSTART;VALUE=DATE:20261231\r\nDTEND;VALUE=DATE:20270101/);
  assert.equal(ics.split('\r\n').filter(l => l === 'BEGIN:VEVENT').length, 1);
  assert.equal(ics.split('\r\n').filter(l => l === 'END:VEVENT').length, 1);
  assert.ok(unfolded.includes('DESCRIPTION:' + escapeICS(pharmacyMessage(trip))));
  for (const line of ics.split('\r\n')) assert.ok(Buffer.byteLength(line, 'utf8') <= 75);
  assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
  assert.equal(ics.replace(/\r\n/g, '').includes('\n'), false);
  assert.throws(() => tripsICS([{ date: 'bad', meds: [] }], T));
});

test('one all-day ICS event per trip with unique stable IDs and no event for an empty plan', () => {
  const trips = planGrouped(T, [med()]).trips;
  const ics = tripsICS(trips, T);
  assert.equal(ics.match(/BEGIN:VEVENT/g).length, trips.length);
  assert.equal(new Set(ics.match(/UID:[^\r]+/g)).size, trips.length);
  assert.equal(ics.match(/DTSTART;VALUE=DATE:/g).length, trips.length);
  assert.equal(tripsICS([], T).includes('VEVENT'), false);
  assert.equal(pharmacyMessage(undefined), '');
  assert.match(pharmacyMessage(trips[0]), /pharmacy or prescriber decides/);
});

test('inputs are not mutated by either planner', () => {
  const meds = Object.freeze([Object.freeze(med())]);
  const options = Object.freeze({ closedWeekdays: Object.freeze([0]), closedDates: Object.freeze([]) });
  assert.doesNotThrow(() => planGrouped(T, meds, options)); assert.doesNotThrow(() => planSeparate(T, meds, options));
});

test('storage migrates old records, persists planner fields, and Delete all clears them', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const memory = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: k => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v), removeItem: k => memory.delete(k),
  } });
  try {
    memory.set('daysleft.v1', JSON.stringify({ meds: [med()], settings: { lead: 12 } }));
    let data = store.load(); assert.deepEqual(data.trips, { buffer: 3, closedWeekdays: [], closedDates: [] });
    data.trips = { buffer: 4, closedWeekdays: [0, 6], closedDates: ['2027-01-01'] };
    data.meds[0] = med({ refillUnits: 30, earliest: '2027-01-01', refillEvery: 20 });
    assert.equal(store.save(data), true); assert.deepEqual(store.load(), data);
    assert.deepEqual(store.wipe(), store.defaults()); assert.deepEqual(store.load(), store.defaults());
    assert.equal(memory.size, 0);
  } finally { if (original) Object.defineProperty(globalThis, 'localStorage', original); else delete globalThis.localStorage; }
});

test('moving a first refill earlier can beat latest-deadline grouping', () => {
  const meds = [med({ onHand: 3, refillUnits: 4, refillEvery: 4 }),
    med({ id: 'b', onHand: 4, refillUnits: 4, refillEvery: 4, earliest: '2027-01-01' })];
  const options = { buffer: 0, horizon: 9 };
  const p = planGrouped(T, meds, options);
  assert.equal(p.count, 3); assert.equal(planSeparate(T, meds, options).count, 4);
  assert.deepEqual(p.trips.map(t => t.date), ['2026-12-28', '2027-01-01', '2027-01-05']);
  simulate(p, meds, T, options); assert.equal(p.count, brute(meds, T, options).count);
});

for (let c = 0; c < 20; c++) {
  const options = { buffer: 3, horizon: 90, closedWeekdays: [0, 6], closedDates: ['2027-01-01'] };
  const meds = Array.from({ length: 4 }, (_, i) => {
    const perDay = [0.5, 1 / 3, 1.5, 2][i], supply = 15 + random(20), stock = 6 + random(20);
    return med({ id: '' + i, perDay, onHand: stock * perDay, refillUnits: supply * perDay,
      earliest: dateAt(T, random(3)), lastTaken: random(2) ? T : null });
  });
  test(`independent 90-day stock simulation with four medicines: seeded case ${c + 1}`, () => {
    const grouped = planGrouped(T, meds, options), separate = planSeparate(T, meds, options);
    assert.equal(grouped.problems.length, 0); assert.equal(separate.problems.length, 0);
    assert.ok(grouped.count <= separate.count);
    simulate(grouped, meds, T, options); simulate(separate, meds, T, options);
  });
}
