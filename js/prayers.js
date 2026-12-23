// Prayer times for a moving observer. Instead of evaluating the usual
// formulas for one fixed place, we follow the aircraft minute by minute and
// find the moments where the sun crosses each prayer's threshold as seen from
// wherever the aircraft is at that moment.

import { sunAt, asrAltitude, horizonDip } from './solar.js';
import { makeFlight, makeJourney, qiblaBearing, qiblaRelative, distanceKm } from './route.js';
import { METHODS, ASR, HIGH_LATITUDE } from './methods.js';

const MIN = 60000;
const HOUR = 60 * MIN;
const ORDER = ['fajr', 'sunrise', 'dhuhr', 'asr', 'maghrib', 'isha'];

function resolveSettings(settings) {
  const method = METHODS[settings.method] ?? METHODS.MWL;
  return {
    method,
    asrFactor: (ASR[settings.asr] ?? ASR.standard).factor,
    highLatitude: HIGH_LATITUDE[settings.highLatitude] ?? HIGH_LATITUDE.angle,
    visibleHorizon: settings.visibleHorizon !== false,
  };
}

/** Sun altitude of sunrise/sunset for an observer at `altitudeM`. */
export const horizonFor = (altitudeM, visibleHorizon) => -0.833 - (visibleHorizon ? horizonDip(altitudeM) : 0);

/** Everything the detectors need at time t. */
function observe(track, t) {
  const p = track.at(t);
  const sun = sunAt(t, p.lat, p.lon);
  return { t, p, ...sun };
}

function detectors(cfg) {
  const { method, asrFactor, visibleHorizon } = cfg;
  const horizon = (o) => horizonFor(o.p.altitudeM, visibleHorizon);
  const list = [
    { type: 'fajr', dir: +1, g: (o) => o.altitude + method.fajr },
    { type: 'sunrise', dir: +1, g: (o) => o.altitude - horizon(o) },
    // Transit: hour angle passes through zero. The guard skips the ±180° wrap at solar midnight.
    { type: 'dhuhr', dir: +1, g: (o) => o.hourAngle, valid: (a, b) => Math.abs(a.hourAngle) < 90 && Math.abs(b.hourAngle) < 90 },
    { type: 'asr', dir: -1, g: (o) => o.altitude - asrAltitude(o.p.lat, o.decl, asrFactor), valid: (a, b) => a.hourAngle > 0 && b.hourAngle > 0 },
    {
      type: 'maghrib',
      dir: -1,
      g: method.maghribAngle ? (o) => o.altitude + method.maghribAngle : (o) => o.altitude - horizon(o),
    },
  ];
  if (!method.ishaMinutes) list.push({ type: 'isha', dir: -1, g: (o) => o.altitude + method.isha });
  return list;
}

/** Narrow a sign change of g between observations a and b down to ~1 second. */
function refine(track, det, a, b) {
  let lo = a.t;
  let hi = b.t;
  const glo = det.g(a);
  while (hi - lo > 1000) {
    const mid = (lo + hi) / 2;
    const gm = det.g(observe(track, mid));
    if (Math.sign(gm) === Math.sign(glo)) lo = mid;
    else hi = mid;
  }
  return Math.round((lo + hi) / 2);
}

/** Raw threshold crossings between start and end. */
function findCrossings(track, start, end, cfg, step) {
  const dets = detectors(cfg);
  const found = [];
  let prev = observe(track, start);
  for (let t = start + step; t <= end; t += step) {
    const cur = observe(track, Math.min(t, end));
    for (const det of dets) {
      const g0 = det.g(prev);
      const g1 = det.g(cur);
      const crossed = det.dir > 0 ? g0 < 0 && g1 >= 0 : g0 > 0 && g1 <= 0;
      if (crossed && (!det.valid || det.valid(prev, cur))) {
        found.push({ type: det.type, time: refine(track, det, prev, cur) });
      }
    }
    prev = cur;
  }
  return found.sort((a, b) => a.time - b.time);
}

/**
 * A climbing aircraft can see the sun come back up after it has set, and a
 * descending one can watch a risen sun dip below the horizon again. Keep the
 * first sunset/sunrise as the prayer boundary and mark the repeats as notes.
 */
function classify(raw) {
  const out = [];
  let lastMain = null;
  for (const e of raw) {
    if (e.type === lastMain) {
      out.push({ ...e, note: 'repeat' });
      continue;
    }
    // Sun "rising" in the afternoon or "setting" in the morning can only come
    // from the aircraft's own motion (usually its climb or descent).
    const o = e.sun;
    if (e.type === 'sunrise' && o.hourAngle > 0 && lastMain && lastMain !== 'isha' && lastMain !== 'fajr') {
      out.push({ ...e, note: 'reappears' });
      lastMain = 'sunrise-again';
      continue;
    }
    if (e.type === 'maghrib' && o.hourAngle < 0 && lastMain && lastMain !== 'dhuhr' && lastMain !== 'asr') {
      out.push({ ...e, note: 'dips' });
      lastMain = 'maghrib-again';
      continue;
    }
    if (lastMain === 'sunrise-again' && e.type === 'maghrib') {
      out.push({ ...e, note: 'sets-again' });
      lastMain = 'maghrib';
      continue;
    }
    if (lastMain === 'maghrib-again' && e.type === 'sunrise') {
      out.push({ ...e, note: 'rises-again' });
      lastMain = 'sunrise';
      continue;
    }
    out.push(e);
    lastMain = e.type;
  }
  return out;
}

/**
 * Fixed-interval Isha, plus the high-latitude rule: within each night
 * (Maghrib → Sunrise), Isha may be no later than Maghrib + portion·night and
 * Fajr no earlier than Sunrise − portion·night. Inserts them when missing.
 */
function applyNightRules(events, cfg, track) {
  const { method, highLatitude } = cfg;
  const main = events.filter((e) => !e.note);
  const add = [];
  const drop = new Set();

  for (const m of main.filter((e) => e.type === 'maghrib')) {
    if (method.ishaMinutes) add.push({ type: 'isha', time: m.time + method.ishaMinutes * MIN, rule: 'interval' });
    const sunrise = main.find((e) => e.type === 'sunrise' && e.time > m.time);
    if (!sunrise || sunrise.time - m.time > 24 * HOUR) continue;
    const night = sunrise.time - m.time;
    const inNight = (e) => e.time > m.time && e.time < sunrise.time;

    if (!method.ishaMinutes) {
      const isha = main.find((e) => e.type === 'isha' && inNight(e));
      const latest = m.time + highLatitude.portion(method.isha) * night;
      if (!isha || isha.time > latest) {
        if (isha) drop.add(isha);
        add.push({ type: 'isha', time: Math.round(latest), rule: 'highLatitude' });
      }
    }
    const fajr = main.filter((e) => e.type === 'fajr' && inNight(e)).pop();
    const earliest = sunrise.time - highLatitude.portion(method.fajr) * night;
    if (!fajr || fajr.time < earliest) {
      if (fajr) drop.add(fajr);
      add.push({ type: 'fajr', time: Math.round(earliest), rule: 'highLatitude' });
    }
  }

  const withSun = add.map((e) => {
    const o = observe(track, e.time);
    return { ...e, sun: { altitude: o.altitude, hourAngle: o.hourAngle } };
  });
  return events
    .filter((e) => !drop.has(e))
    .concat(withSun)
    .sort((a, b) => a.time - b.time || ORDER.indexOf(a.type) - ORDER.indexOf(b.type));
}

/**
 * All prayer events along `track` between start and end (Unix ms).
 * Each event: { type, time, note?, rule?, sun:{altitude,hourAngle} }.
 * `note` marks repeats caused by the aircraft's motion (not a new prayer time);
 * `rule` marks times set by a convention rather than the sun's angle.
 */
export function computeEvents(track, start, end, settings, step = MIN) {
  const cfg = resolveSettings(settings);
  const raw = findCrossings(track, start, end, cfg, step).map((e) => {
    const o = observe(track, e.time);
    return { ...e, sun: { altitude: o.altitude, hourAngle: o.hourAngle } };
  });
  return applyNightRules(classify(raw), cfg, track);
}

/** Decorate an event with where the aircraft is and which way the Qibla lies. */
export function locate(track, e) {
  const p = track.at(e.time);
  return { ...e, position: p, qibla: qiblaBearing(p), qiblaRelative: qiblaRelative(p) };
}

/** The prayer whose time it is at `t` (null after sunrise until Dhuhr). */
export function currentPrayer(events, t) {
  const past = events.filter((e) => !e.note && e.time <= t);
  const last = past[past.length - 1];
  if (!last || last.type === 'sunrise') return last ? { type: null, since: last } : null;
  return { type: last.type, since: last };
}

export const nextEvent = (events, t) => events.find((e) => !e.note && e.time > t) ?? null;

/**
 * Plan a flight: `from`/`to` are {lat, lon, ...}, `depart`/`arrive` Unix ms.
 * Returns the in-flight events plus what's in effect at take-off and next after landing.
 */
export function planFlight({ from, to, depart, arrive, settings }) {
  return planTrip({ legs: [{ from, to, depart, arrive }], settings });
}

/**
 * Plan a journey of one or more flights. `legs` are {from, to, depart, arrive} in
 * order; each leg's `from` is the previous leg's `to`. Between legs the
 * passenger is on the ground at the connecting airport, so prayer times there
 * are that city's ordinary times. Events from take-off to final landing are in
 * `inFlight` (the name predates connections); `e.position.layover` marks the
 * ones that fall on the ground at a connection.
 */
export function planTrip({ legs, settings }) {
  const track = makeJourney(legs.map((l) => makeFlight({ ...l, cruiseM: settings.cruiseM })));
  return planTrack(track, settings);
}

function planTrack(track, settings) {
  const { depart, arrive } = track;
  // Scan a day either side so nights that straddle the flight are complete.
  const events = computeEvents(track, depart - 30 * HOUR, arrive + 30 * HOUR, settings).map((e) => locate(track, e));
  const inFlight = events.filter((e) => e.time > depart && e.time < arrive);
  const atDeparture = currentPrayer(events, depart);
  const afterArrival = nextEvent(events, arrive);

  const samples = [];
  const cfg = resolveSettings(settings);
  const sampleStep = Math.max(MIN, Math.round((arrive - depart) / 240));
  for (let t = depart; t <= arrive; t += sampleStep) {
    const o = observe(track, t);
    samples.push({ t, altitude: o.altitude, horizon: horizonFor(o.p.altitudeM, cfg.visibleHorizon) });
  }
  return { track, events, inFlight, atDeparture, afterArrival, samples };
}

/**
 * Re-plan the rest of the journey from a live GPS fix
 * ({lat, lon, altitudeM?, heading?, speed? m/s}) at time `now`, taken in the air
 * on leg `legIndex` of `plan`: straight on to that leg's destination, arriving
 * at the scheduled time or, if that has passed, at the fix's ground speed; then
 * the remaining legs as scheduled (pushed later if this leg now lands after the
 * next one was due to leave).
 */
export function planFromFix({ plan, fix, now, settings, legIndex = 0 }) {
  const legs = plan.track.legs ?? [plan.track];
  const leg = legs[legIndex];
  const to = leg.to;
  const remainingKm = distanceKm(fix, to);
  const speed = fix.speed > 50 ? fix.speed : 250;
  const arrive = leg.arrive > now + 10 * MIN ? leg.arrive : now + ((remainingKm * 1000) / speed) * 1000;
  const cruiseM = fix.altitudeM > 1000 ? fix.altitudeM : settings.cruiseM;
  const flights = [makeFlight({ from: fix, to, depart: now, arrive, cruiseM, climbMin: 0, startAltitudeM: cruiseM })];
  let shift = 0;
  for (const l of legs.slice(legIndex + 1)) {
    const prevArrive = flights[flights.length - 1].arrive;
    // A late arrival can't be followed by a departure before it: keep at least 20 min on the ground.
    shift = Math.max(shift, prevArrive + 20 * MIN - l.depart);
    const s = Math.max(0, shift);
    flights.push(makeFlight({ from: l.from, to: l.to, depart: l.depart + s, arrive: l.arrive + s, cruiseM: settings.cruiseM }));
  }
  const track = makeJourney(flights);
  const events = computeEvents(track, now - 30 * HOUR, track.arrive + 30 * HOUR, settings).map((e) => locate(track, e));
  const here = { ...track.at(now), ...(Number.isFinite(fix.heading) ? { heading: fix.heading } : {}) };
  return { track, events, here, arrive, remainingKm };
}
