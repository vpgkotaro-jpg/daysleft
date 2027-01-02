// All data stays in this browser's localStorage. No network calls.
const KEY = 'daysleft.v1';
export const defaults = () => ({ meds: [], settings: { lead: 7 }, card: { name: '', allergies: '', contact: '' }, trips: { buffer: 3, closedWeekdays: [], closedDates: [] } });

export function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return defaults();
    const d = JSON.parse(raw);
    return { ...defaults(), ...d, settings: { ...defaults().settings, ...d.settings }, card: { ...defaults().card, ...d.card }, trips: { ...defaults().trips, ...d.trips } };
  } catch { return defaults(); }
}

export function save(data) {
  try { localStorage.setItem(KEY, JSON.stringify(data)); return true; } catch { return false; }
}

export function wipe() {
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
  return defaults();
}
