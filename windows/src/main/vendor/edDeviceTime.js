/* Copied unchanged from Ed22 rules/edDeviceTime.js (md5 5140336267070fe53a4b2ef8cf0147d2; the block appTools.js pastes as deviceTime, edDeviceTime cd4cd84f).
   Do not edit here: update the Ed22 source and copy it again. Tested against the shared device-time-cases.json (test/fixtures). */
var edDeviceTime =
(()=>{
	/* Device-wide screen time for one child (Ryan t346u, Nov 13 2026): allowed hours + a daily maximum for the WHOLE tablet, on top of the
	   per-tool / per-app rules. Kotlin twin: kiosk DeviceTime.kt, checked against the same device-time-cases.json.
	   cfg = students/{sid}.deviceTime = {windows: [{days?, start, end}], limits: [{days?, minutes}]}
	     windows: the hours the child may use the device on those days (start inclusive, end exclusive, start < end: no overnight windows).
	              A day with no window = any time that day. Several windows on one day = any of them.
	     limits:  the most minutes per local day on those days (the smallest one wins when two match). A day with no limit = no limit.
	     days: 0 = Sunday … 6 = Saturday; missing / empty = every day.
	   Times are the TABLET's wall clock (its own clock + time zone); a day = the tablet's local date.
	   policy.deviceTime (compiled onto every device by appTools.policy.compile) = {students: {sid: cfg}, elsewhere: {sid: {date, minutes}},
	     extra: {sid: until ms}, warnMinutes}. extra = "30 more minutes" from a parent (still counted as used). Parent mode = never limited. */
	const LIMIT_MAX = 720, MAX = 14, WARN = 5, EXTRA_MS = 30 * 60e3;
	const arr = a=>Array.isArray(a) ? a : [];
	const minutes = hhmm=>{ let m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm || ''); return m ? +m[1] * 60 + +m[2] : null; };
	const dayOk = (days, d)=>!arr(days).length || arr(days).includes(d);
	const at = (now, dayOffset, min)=>new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, 0, min).getTime();
	const pad = n=>('0' + n).slice(-2);
	const dayKey = t=>{ let d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
	/* [{s, e}] minutes, sorted, for weekday d (broken windows are skipped: never widened to "any time" because one window is broken) */
	const windowsOn = (cfg, d)=>arr(cfg && cfg.windows).filter(w=>w && dayOk(w.days, d)).map(w=>({s: minutes(w.start), e: minutes(w.end)}))
		.filter(w=>w.s !== null && w.e !== null && w.s < w.e).sort((a, b)=>a.s - b.s);
	/* a day whose only windows are broken is closed, not open */
	const hasWindowsOn = (cfg, d)=>arr(cfg && cfg.windows).some(w=>w && dayOk(w.days, d));
	const limitOn = (cfg, d)=>{
		let l = arr(cfg && cfg.limits).filter(x=>x && dayOk(x.days, d)).map(x=>Number(x.minutes)).filter(m=>Number.isFinite(m) && m >= 0);
		return l.length ? Math.min(...l) : null;
	};
	const has = cfg=>arr(cfg && cfg.windows).length > 0 || arr(cfg && cfg.limits).length > 0;
	/* when the child may use the device again: later today (dayOffset 0, if today's minutes are not used up) or a later day */
	const nextOpen = (cfg, now, todayOk)=>{
		let ms = now.getTime();
		if(todayOk){
			let later = windowsOn(cfg, now.getDay()).map(w=>at(now, 0, w.s)).filter(t=>t > ms);
			if(later.length) return Math.min(...later);
		}
		for(let off = 1; off <= 7; off++){
			let d = (now.getDay() + off) % 7, ws = windowsOn(cfg, d), lim = limitOn(cfg, d);
			if(lim === 0) continue;
			if(ws.length) return at(now, off, ws[0].s);
			if(!hasWindowsOn(cfg, d)) return at(now, off, 0);
		}
		return null;
	};
	/* core: {allowed, why: 'open'|'extra'|'ok'|'window'|'limit', left (min, Infinity = no limit), until (ms this answer ends), next (ms, when blocked),
	   limit, used} */
	const core = (cfg, now, used, extraUntil)=>{
		let ms = now.getTime(), d = now.getDay(), u = Math.max(0, Number(used) || 0);
		if(typeof extraUntil == 'number' && extraUntil > ms)
			return {allowed: true, why: 'extra', left: Math.ceil((extraUntil - ms) / 60e3), until: extraUntil, next: null, limit: null, used: u};
		if(!has(cfg))
			return {allowed: true, why: 'open', left: Infinity, until: null, next: null, limit: null, used: u};
		let lim = limitOn(cfg, d), ws = windowsOn(cfg, d), closedDay = !ws.length && hasWindowsOn(cfg, d);
		if(lim !== null && u >= lim)
			return {allowed: false, why: 'limit', left: 0, until: null, next: nextOpen(cfg, now, false), limit: lim, used: u};
		let win = ws.find(w=>at(now, 0, w.s) <= ms && ms < at(now, 0, w.e));
		if(closedDay || (ws.length && !win))
			return {allowed: false, why: 'window', left: lim === null ? Infinity : lim - u, until: null, next: nextOpen(cfg, now, !closedDay), limit: lim, used: u};
		let left = lim === null ? Infinity : lim - u, end = win ? at(now, 0, win.e) : at(now, 1, 0);
		let until = left === Infinity ? end : Math.min(end, ms + Math.ceil(left * 60e3));
		return {allowed: true, why: 'ok', left, until, next: null, limit: lim, used: u};
	};
	/* + ends (the device really closes at `until`, so warn before it) and warn (it does within warnMinutes) */
	const state = (cfg, now, used, extraUntil, warnMinutes)=>{
		let s = core(cfg, now, used, extraUntil), w = Number(warnMinutes) > 0 ? Number(warnMinutes) : WARN;
		s.ends = false; s.warn = false;
		if(s.allowed && typeof s.until == 'number'){
			let then = new Date(s.until + 1000), sameDay = dayKey(s.until + 1000) == dayKey(now.getTime());
			let usedThen = sameDay ? s.used + (s.until - now.getTime()) / 60e3 : 0;
			s.ends = !core(cfg, then, usedThen, null).allowed;
			s.warn = s.ends && s.until - now.getTime() <= w * 60e3;
		}
		return s;
	};
	/* the device's policy.deviceTime for the active child; usedHere = minutes on THIS tablet today, localExtra = a PIN grant on the tablet */
	const forStudent = (dt, now, sid, usedHere, localExtra)=>{
		if(!sid) return {allowed: true, why: 'parent', left: Infinity, until: null, next: null, limit: null, used: 0, ends: false, warn: false};
		let cfg = dt && dt.students && dt.students[sid], el = dt && dt.elsewhere && dt.elsewhere[sid];
		let away = el && el.date == dayKey(now.getTime()) ? Math.max(0, Number(el.minutes) || 0) : 0;
		let extra = Math.max(Number(dt && dt.extra && dt.extra[sid]) || 0, Number(localExtra) || 0) || null;
		return state(cfg, now, (Number(usedHere) || 0) + away, extra, dt && dt.warnMinutes);
	};
	/* a clean copy of a parent's settings; throws Error with a parent-readable message */
	const normalize = cfg=>{
		let days = l=>{ let d = Array.from(new Set(arr(l).map(Number).filter(x=>Number.isInteger(x) && x >= 0 && x <= 6))).sort((a, b)=>a - b); return d.length && d.length < 7 ? d : null; };
		let windows = arr(cfg && cfg.windows), limits = arr(cfg && cfg.limits);
		if(windows.length > MAX || limits.length > MAX) throw new Error('That is too many time settings.');
		let out = {windows: windows.map(w=>{
			let s = minutes(w && w.start), e = minutes(w && w.end);
			if(s === null || e === null) throw new Error('Give both a start and an end time.');
			if(s >= e) throw new Error('The end time must be later than the start time (on the same day).');
			let o = {start: w.start, end: w.end}, d = days(w.days);
			if(d) o.days = d;
			return o;
		}), limits: limits.map(x=>{
			let m = Number(x && x.minutes);
			if(!Number.isInteger(m) || m < 1 || m > LIMIT_MAX) throw new Error(`The daily limit must be 1 to ${LIMIT_MAX} minutes.`);
			let o = {minutes: m}, d = days(x.days);
			if(d) o.days = d;
			return o;
		})};
		return out;
	};
	return {LIMIT_MAX, MAX, WARN, EXTRA_MS, minutes, dayKey, windowsOn, limitOn, has, nextOpen, state, forStudent, normalize};
})()
;
if(typeof module != 'undefined') module.exports = edDeviceTime;
