// Refill arithmetic only. Pickups happen before that day's dose; the reserve
// must remain after each day's dose. Today is skipped only when already logged.
import { addDays, daysBetween, daysLeft } from './daysleft.js';

export const weekday = iso => new Date(iso + 'T00:00:00Z').getUTCDay();
export const validDate = iso => typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(iso)
  && Number.isFinite(Date.parse(iso + 'T00:00:00Z')) && addDays(iso, 0) === iso;
export const defaultRefillEvery = (med, buffer = 3) => Math.max(1, daysLeft(med.refillUnits, med.perDay) - buffer);

function prepare(today, meds, options) {
  const { buffer = 3, closedWeekdays = [], closedDates = [], horizon = 90 } = options;
  if (!validDate(today) || !Number.isInteger(buffer) || buffer < 0 || !Number.isInteger(horizon) || horizon < 1 || horizon > 366
    || !Array.isArray(closedWeekdays) || closedWeekdays.some(d => !Number.isInteger(d) || d < 0 || d > 6)
    || !Array.isArray(closedDates) || closedDates.some(d => !validDate(d))) throw new Error('Check the dates, reserve days and planning period (1–366 days).');
  const closed = new Set(closedDates);
  const open = d => !closedWeekdays.includes(weekday(d)) && !closed.has(d);
  const dates = Array.from({ length: horizon }, (_, i) => addDays(today, i));
  const days = dates.map((d, i) => open(d) ? i : -1).filter(i => i >= 0);
  const previous = n => days.findLast(d => d <= n);
  const problems = [], items = [], ids = new Set();
  for (const med of meds) {
    const problem = (reason, extra = {}) => problems.push({ id: med.id, name: med.name, reason, ...extra });
    if (!med.id || ids.has(med.id)) throw new Error('Each medicine needs a unique ID.');
    ids.add(med.id);
    if (!Number.isFinite(med.onHand) || med.onHand < 0 || !Number.isFinite(med.perDay) || med.perDay <= 0) {
      problem('Enter a valid count and daily amount.'); continue;
    }
    if (daysLeft(med.onHand, med.perDay) < buffer) {
      // Recovery is a flagged action, not a fabricated safe refill schedule.
      // Look beyond the horizon too, using the finite closure list's last date.
      let nextOpen = null;
      if (new Set(closedWeekdays).size < 7) {
        const end = Math.max(0, ...closedDates.map(d => daysBetween(today, d))) + 7;
        for (let d = 0; d <= end; d++) if (open(addDays(today, d))) { nextOpen = addDays(today, d); break; }
      }
      problem(nextOpen ? `Already below the reserve. Go on the next open day, ${nextOpen}; confirm supply with the pharmacy. This medicine is not in the safe plan.`
        : 'Already below the reserve. No open day is available; contact the pharmacy.', { nextOpen });
      continue;
    }
    if (!Number.isFinite(med.refillUnits) || med.refillUnits <= 0) { problem('Enter units per refill above zero.'); continue; }
    if (med.earliest && !validDate(med.earliest)) { problem('Enter a valid earliest pharmacy date.'); continue; }
    const gap = med.refillEvery ?? defaultRefillEvery(med, buffer);
    if (!Number.isInteger(gap) || gap < 1) { problem('Minimum days between refills must be a whole number of at least 1.'); continue; }
    const shift = med.lastTaken === today ? 1 : 0;
    const first = Math.max(0, med.earliest ? daysBetween(today, med.earliest) : 0);
    const deadlines = [];
    // Deadline k depends on cumulative supply, NOT on when earlier refills occur.
    for (let k = 0; k <= horizon; k++) {
      const deadline = daysLeft(med.onHand + k * med.refillUnits, med.perDay) - buffer + shift;
      if (deadline >= horizon) break;
      deadlines.push(deadline);
    }
    const latest = [...deadlines];
    // Tighten backwards so a late pickup cannot make a later gap impossible.
    for (let k = latest.length - 1; k >= 0; k--) latest[k] = previous(Math.min(latest[k], k + 1 < latest.length ? latest[k + 1] - gap : horizon - 1)) ?? -1;
    if (latest.length > horizon || (latest.length && latest[0] < first)) {
      const runout = daysLeft(med.onHand, med.perDay) + shift;
      problem(first > runout ? 'The earliest pharmacy date is after the supply runs out.'
        : first > deadlines[0] ? 'The earliest pharmacy date is after the reserve deadline.'
          : 'Open days and the minimum refill interval cannot keep the reserve throughout this period.');
      continue;
    }
    items.push({ med, gap, first, deadlines, latest });
  }
  return { today, horizon, buffer, dates, days, items, problems };
}

function result(p, schedule) {
  const byDay = new Map();
  for (const { day, index } of schedule) {
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(p.items[index].med);
  }
  const trips = [...byDay].sort((a, b) => a[0] - b[0]).map(([day, meds]) => ({ date: p.dates[day], meds }));
  return { trips, count: trips.length, problems: p.problems, horizon: p.horizon,
    medicines: p.items.map(i => ({ id: i.med.id, latestSafe: addDays(p.today, daysLeft(i.med.onHand, i.med.perDay) - p.buffer + (i.med.lastTaken === p.today ? 1 : 0)) })) };
}

const separateSchedule = p => p.items.flatMap((item, index) => item.latest.map(day => ({ day, index })));
export function planSeparate(today, meds, options = {}) {
  const p = prepare(today, meds, options);
  return result(p, separateSchedule(p));
}

/** Provably minimal, not a heuristic: exact branch-and-bound over pickup days.
 * On any fixed set of trip days, taking each needed refill at its first eligible
 * trip dominates delaying it: its kth pickup is no later, so neither its deadline
 * nor its next minimum interval is harmed. Extra (unneeded) refills are omitted.
 * Between eligibility changes the earliest open day dominates later days with
 * the same eligible medicines. Explore every such change. Prune only with a
 * proven lower bound (maximum remaining refills) and identical-state memoization.
 * Finally move the chosen trips later without changing membership or trip count.
 * Worst-case exponential; no search cutoff or heuristic fallback hides that.
 */
export function planGrouped(today, meds, options = {}) {
  const p = prepare(today, meds, options), n = p.items.length;
  let best = result(p, separateSchedule(p)).trips.map(trip => ({ day: daysBetween(today, trip.date), indices: trip.meds.map(m => p.items.findIndex(i => i.med.id === m.id)) }));
  const seen = new Map();
  function search(counts, last, path, after) {
    const remaining = p.items.map((item, i) => item.latest.length - counts[i]);
    const lower = Math.max(0, ...remaining);
    if (!lower) { if (path.length < best.length) best = path; return; }
    if (path.length + lower >= best.length) return;
    const key = counts.join(',') + '/' + last.join(',');
    if ((seen.get(key) ?? Infinity) <= path.length) return;
    seen.set(key, path.length);
    const releases = p.items.map((item, i) => counts[i] ? last[i] + item.gap : item.first);
    const limit = Math.min(...p.items.map((item, i) => remaining[i] ? item.latest[counts[i]] : Infinity));
    const candidates = new Map();
    for (const day of p.days) {
      if (day <= after || day > limit) continue;
      const indices = p.items.flatMap((_, i) => remaining[i] && releases[i] <= day ? [i] : []);
      if (indices.length && !candidates.has(indices.join(','))) candidates.set(indices.join(','), { day, indices });
    }
    for (const trip of [...candidates.values()].reverse()) {
      const next = [...counts], times = [...last];
      for (const i of trip.indices) { next[i]++; times[i] = trip.day; }
      search(next, times, [...path, trip], trip.day);
    }
  }
  search(Array(n).fill(0), Array(n).fill(-1), [], -1);
  // Shift from the end: preserve order, absolute deadlines and each refill gap.
  const counts = p.items.map(item => item.latest.length), next = Array(n).fill(Infinity);
  for (let j = best.length - 1; j >= 0; j--) {
    let limit = j + 1 < best.length ? best[j + 1].day - 1 : p.horizon - 1;
    for (const i of best[j].indices) limit = Math.min(limit, p.items[i].deadlines[--counts[i]], next[i] - p.items[i].gap);
    best[j].day = p.days.findLast(day => day <= limit);
    for (const i of best[j].indices) next[i] = best[j].day;
  }
  return result(p, best.flatMap(trip => trip.indices.map(index => ({ day: trip.day, index }))));
}

const medText = m => `${m.name}${m.strength ? ' ' + m.strength : ''}: ${m.refillUnits} units`;
export function pharmacyMessage(trip) {
  if (!trip) return '';
  return [`Could you confirm a pickup on ${trip.date} for:`, ...trip.meds.map(m => '- ' + medText(m)),
    'These dates are arithmetic estimates. The pharmacy or prescriber decides what can be refilled and when. Please confirm the quantities and date.'].join('\n');
}

// RFC 5545 TEXT escaping (CSV is not exported). Fold at 75 UTF-8 octets,
// including continuation whitespace; never split a multibyte character.
export const escapeICS = value => String(value).replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/;/g, '\\;').replace(/,/g, '\\,');
function fold(line) {
  const encoder = new TextEncoder();
  let out = '', width = 0;
  for (const ch of line) {
    const bytes = encoder.encode(ch).length;
    if (width + bytes > 75) { out += '\r\n '; width = 1; }
    out += ch; width += bytes;
  }
  return out;
}
export function tripsICS(trips, today) {
  if (!validDate(today) || trips.some(t => !validDate(t.date))) throw new Error('Invalid calendar date.');
  const compact = date => date.replace(/-/g, '');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//DaysLeft//One trip//EN', 'CALSCALE:GREGORIAN'];
  trips.forEach((trip, i) => lines.push('BEGIN:VEVENT', `UID:onetrip-${compact(today)}-${compact(trip.date)}-${i}@daysleft.local`,
    `DTSTAMP:${compact(today)}T000000Z`, `DTSTART;VALUE=DATE:${compact(trip.date)}`, `DTEND;VALUE=DATE:${compact(addDays(trip.date, 1))}`,
    'SUMMARY:Pharmacy pickup (confirm with pharmacy)', 'DESCRIPTION:' + escapeICS(pharmacyMessage(trip)), 'END:VEVENT'));
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}
