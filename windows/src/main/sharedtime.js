'use strict';
/**
 * One shared screen-time record per child per local day, used by every device (Ryan pt918u):
 *
 *   students/{sid}/team/portfolio/screenTime/{YYYY-MM-DD} = {
 *     studentId, date,
 *     devices: { <deviceKey>: { platform, name, tz, at, use: { <tool>: { tHHMM: seconds } } } }
 *   }
 *
 * tool = "all" (the device's whole screen time) or an app key (package with dots as '~', like students.appAccess).
 * tHHMM = seconds used in that local minute. Each device writes only its own devices.<key> leaves (merge), with the absolute
 * seconds it counted, so a retried or queued write never double counts and two devices never overwrite each other.
 * Every device reads the doc and adds the OTHER devices' minutes to its own when it checks a limit.
 * Pure: no I/O here (main.js does the reads and writes). Kotlin twin: Little Explorer SharedTimePlan.kt.
 */
const ALL = 'all';
const WEB22 = 'org~ed22~web22';
const pad = (n) => String(n).padStart(2, '0');
const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const startOfDay = (ms) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
const slotKey = (minuteOfDay) => `t${pad(Math.floor(minuteOfDay / 60))}${pad(minuteOfDay % 60)}`;
/** ms of the start of slot tHHMM on the local day that starts at dayStart (null for a bad key). */
const slotStart = (dayStart, key) => {
  const m = /^t([01]\d|2[0-3])([0-5]\d)$/.exec(key || '');
  if (!m) return null;
  const d = new Date(dayStart);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), +m[1], +m[2]).getTime();
};
const docPath = (sid, date) => `students/${sid}/team/portfolio/screenTime/${date}`;

/** {tHHMM: whole seconds} for the local day of dayStart, from [[fromMs, toMs], ...] chunks. */
function slotsOf(chunks, dayStart) {
  const end = startOfDay(dayStart + 36 * 3600000);
  const ms = {};
  for (const [a0, b0] of chunks || []) {
    let a = Math.max(a0, dayStart);
    const b = Math.min(b0, end);
    while (a < b) {
      const d = new Date(a);
      const next = Math.min(b, new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes() + 1).getTime());
      const k = slotKey(d.getHours() * 60 + d.getMinutes());
      ms[k] = (ms[k] || 0) + (next - a);
      a = next;
    }
  }
  const out = {};
  for (const [k, v] of Object.entries(ms)) { const s = Math.min(60, Math.round(v / 1000)); if (s > 0) out[k] = s; }
  return out;
}

/** The leaves of `now` ({tool: {slot: seconds}}) that differ from `sent` (same shape), or null when nothing changed. */
function changed(now, sent) {
  let out = null;
  for (const [tool, slots] of Object.entries(now || {})) {
    for (const [k, v] of Object.entries(slots || {})) {
      if (sent && sent[tool] && sent[tool][k] === v) continue;
      out = out || {};
      (out[tool] = out[tool] || {})[k] = v;
    }
  }
  return out;
}

/** Minutes the devices other than `self` used `tool` in [from, to) (a minute counts when it starts in range). docs = {date: devices}. */
function othersMinutes(docs, self, tool, from, to) {
  let sec = 0;
  for (const [date, devices] of Object.entries(docs || {})) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!m) continue;
    const dayStart = new Date(+m[1], +m[2] - 1, +m[3]).getTime();
    for (const [key, dev] of Object.entries(devices || {})) {
      if (key === self || !dev || !dev.use || !dev.use[tool]) continue;
      for (const [k, v] of Object.entries(dev.use[tool])) {
        const t = slotStart(dayStart, k);
        if (t !== null && t >= from && t < to && Number(v) > 0) sec += Math.min(60, Number(v));
      }
    }
  }
  return sec / 60;
}

module.exports = { ALL, WEB22, dayKey, startOfDay, slotKey, slotStart, slotsOf, changed, othersMinutes, docPath };
