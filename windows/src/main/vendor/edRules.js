/* Copied unchanged from Ed22 rules/edRules.js (md5 d7da709563d0ac538a5756855dc7c573; appTools.js engine edRules 4af8e5c0). Do not edit here. */
/* edRules: the ONE source of the allowed-apps rule logic. build.sh pastes the block between the markers into
   /mobile js (js.apps.engine) and explorerDevices.js (explorerDevices.engine); test/drift.test.js fails if a copy differs.
   Edit only this file, then run scripts/build.sh. Node: require('./edRules.js'). */
var edRules =
/* >>> edRules */
(()=>{
	/* policy.allowedApps[i] = {package, until, days?, studentIds?,                 legacy single rule (until = ms or null)
	                           rules?: [{days?, studentIds?, start?, end?, minutesPerDay?}], extraUntil?}
	   rules non-empty: ANY rule with a matching day, child and window that still has minutes left = allowed; top-level days/studentIds
	   are then only a copy for older /mobile builds and are ignored here. Times = the tablet's local wall clock, start inclusive,
	   end exclusive, start > end = overnight (days = the day it starts), no start/end = all day. A limit is per child, per rule, per
	   window. extraUntil = allowed for every child past rules and limits (the time still counts as used). */
	const MAX = 10, LIMIT_MAX = 720;
	const minutes = hhmm=>{ let m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm || ''); return m ? +m[1] * 60 + +m[2] : null; };
	const arr = a=>Array.isArray(a) ? a : [];
	const kidOk = (ids, sid)=>!arr(ids).length || !sid || ids.includes(sid);
	const dayOk = (days, d)=>!arr(days).length || days.includes(d);
	const at = (now, dayOffset, min)=>new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, 0, min).getTime();
	const timed = r=>{ let s = minutes(r && r.start), e = minutes(r && r.end); return s !== null && e !== null && s !== e; };
	const limitOf = r=>Number(r && r.minutesPerDay) > 0 ? Number(r.minutesPerDay) : null;
	/* the window instance of rule r that contains now, [fromMs, toMs), or null. "Any time" = the whole local day */
	const windowNow = (r, now)=>{
		let d = now.getDay(), t = now.getHours() * 60 + now.getMinutes(), s = minutes(r.start), e = minutes(r.end);
		if(!timed(r))
			return dayOk(r.days, d) ? [at(now, 0, 0), at(now, 1, 0)] : null;
		if(s < e)
			return dayOk(r.days, d) && t >= s && t < e ? [at(now, 0, s), at(now, 0, e)] : null;
		if(dayOk(r.days, d) && t >= s) return [at(now, 0, s), at(now, 1, e)];				// overnight, started today
		if(dayOk(r.days, (d + 6) % 7) && t < e) return [at(now, -1, s), at(now, 0, e)];		// overnight, started yesterday
		return null;
	};
	/* null = the rule doesn't apply now, else {left: minutes (Infinity = no limit), until: window end ms, limit} */
	const ruleState = (pkg, r, now, sid, used)=>{
		if(!r || !kidOk(r.studentIds, sid))
			return null;
		let w = windowNow(r, now);
		if(!w)
			return null;
		let limit = limitOf(r);
		let left = limit === null ? Infinity : Math.max(0, limit - (used ? used(pkg, sid, w[0], now.getTime()) || 0 : 0));
		return {left, until: w[1], limit};
	};
	const hasRules = e=>!!e && arr(e.rules).length > 0;
	/* {allowed, left, until, limit, why: 'extra'|'rule'|'rules'|'legacy'}; the most generous matching rule wins.
	   used(pkg, studentId, fromMs, toMs) -> minutes used; missing = 0 (only the Android app can know) */
	const state = (entry, now, sid, used)=>{
		let ms = now.getTime();
		if(!entry)
			return {allowed: false, why: 'none'};
		if(hasRules(entry)){
			if(typeof entry.extraUntil == 'number' && entry.extraUntil > ms)
				return {allowed: true, left: Math.ceil((entry.extraUntil - ms) / 60e3), until: entry.extraUntil, limit: null, why: 'extra'};
			let best = null;
			entry.rules.forEach(r=>{
				let s = ruleState(entry.package, r, now, sid, used);
				if(s && s.left > 0 && (!best || s.left > best.left || (s.left == best.left && s.until > best.until)))
					best = s;
			});
			return best ? Object.assign({allowed: true, why: 'rule'}, best) : {allowed: false, why: 'rules'};
		}
		let u = entry.until;		// legacy entry: until + optional days / studentIds, no limits
		let ok = (u === null || u === undefined || (typeof u == 'number' && u > ms)) && dayOk(entry.days, now.getDay()) && kidOk(entry.studentIds, sid);
		return ok ? {allowed: true, left: Infinity, until: typeof u == 'number' ? u : null, limit: null, why: 'legacy'} : {allowed: false, why: 'legacy'};
	};
	const allowed = (entry, now, sid, used)=>state(entry, now, sid, used).allowed;
	/* the rules shown in the editor: entry.rules, or a legacy entry as one rule (its days / children, any time, no limit) */
	const rulesOf = e=>{
		if(!e) return [];
		if(hasRules(e)) return e.rules;
		let r = {};
		if(arr(e.days).length) r.days = e.days.slice();
		if(arr(e.studentIds).length) r.studentIds = e.studentIds.slice();
		return [r];
	};
	/* a clean copy of one rule; throws Error with a parent-readable message */
	const normalizeRule = (r, n)=>{
		let out = {}, where = n ? `Rule ${n}: ` : '';
		let days = Array.from(new Set(arr(r && r.days).map(Number).filter(d=>Number.isInteger(d) && d >= 0 && d <= 6))).sort((a, b)=>a - b);
		if(days.length && days.length < 7) out.days = days;
		let ids = Array.from(new Set(arr(r && r.studentIds).filter(id=>typeof id == 'string' && id)));
		if(ids.length) out.studentIds = ids;
		let hasS = !!(r && r.start), hasE = !!(r && r.end);
		if(hasS || hasE){
			let s = minutes(r.start), e = minutes(r.end);
			if(s === null || e === null)
				throw new Error(`${where}give both a start and an end time.`);
			if(s === e)
				throw new Error(`${where}the start and end time are the same. Pick "Any time" for the whole day.`);
			out.start = r.start; out.end = r.end;
		}
		let m = r && r.minutesPerDay;
		if(m !== undefined && m !== null && m !== '' && Number(m) !== 0){
			m = Number(m);
			if(!Number.isInteger(m) || m < 1 || m > LIMIT_MAX)
				throw new Error(`${where}the time limit must be 1 to ${LIMIT_MAX} minutes.`);
			out.minutesPerDay = m;
		}
		return out;
	};
	const normalize = rules=>{
		rules = arr(rules);
		if(rules.length > MAX)
			throw new Error(`An app can have at most ${MAX} rules.`);
		return rules.map((r, i)=>normalizeRule(r, rules.length > 1 ? i + 1 : 0));
	};
	/* top-level days / studentIds for older /mobile builds: the union of the rules (missing = every day / every child) */
	const mirror = rules=>{
		let out = {}, days = new Set(), ids = new Set(), allDays = false, allKids = false;
		arr(rules).forEach(r=>{
			if(arr(r.days).length) r.days.forEach(d=>days.add(d)); else allDays = true;
			if(arr(r.studentIds).length) r.studentIds.forEach(id=>ids.add(id)); else allKids = true;
		});
		if(!allDays && days.size && days.size < 7) out.days = Array.from(days).sort((a, b)=>a - b);
		if(!allKids && ids.size) out.studentIds = Array.from(ids);
		return out;
	};
	/* the next window start later today for this child (minutes after midnight), or null */
	const nextStart = (entry, now, sid)=>{
		let t = now.getHours() * 60 + now.getMinutes(), best = null;
		rulesOf(entry).forEach(r=>{
			if(!kidOk(r.studentIds, sid) || !dayOk(r.days, now.getDay()) || !timed(r)) return;
			let s = minutes(r.start);
			if(s > t && (best === null || s < best)) best = s;
		});
		return best;
	};
	return {MAX, LIMIT_MAX, minutes, timed, limitOf, windowNow, state, allowed, hasRules, rulesOf, normalize, mirror, nextStart};
})()
/* <<< edRules */
;
if(typeof module != 'undefined') module.exports = edRules;
