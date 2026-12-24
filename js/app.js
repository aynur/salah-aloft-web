import { planTrip, planFromFix, computeEvents, currentPrayer, nextEvent, locate } from './prayers.js';
import { METHODS, ASR, HIGH_LATITUDE, PRAYERS, DEFAULT_SETTINGS } from './methods.js';
import { loadAirports, byCode, search, nearest } from './airports.js';
import { zonedToUtc, utcToZoned, fmtTime, fmtDay, fmtDuration } from './time.js';
import { qiblaBearing } from './route.js';
import { norm180, norm360 } from './solar.js';
import { isNative, watchPosition, compass, reminders } from './platform.js';

const MIN = 60000;
const HOUR = 60 * MIN;
const FT = 0.3048;
const PRAYER_TYPES = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha'];

// ——— persistence (per-device convenience; the app works without it) ———
const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(`salah-aloft:${key}`);
      return v ? { ...fallback, ...JSON.parse(v) } : fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`salah-aloft:${key}`, JSON.stringify(value));
    } catch {
      /* private mode or storage blocked */
    }
  },
};

const today = new Date();
const MAX_LEGS = 4;
const LEG_FIELDS = { from: '', to: '', date: '', time: '', mode: 'duration', durH: '', durM: '', arrDate: '', arrTime: '' };
const EXAMPLE = {
  legs: [
    {
      ...LEG_FIELDS,
      from: 'LHR',
      to: 'KUL',
      date: `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`,
      time: '21:30',
      durH: 12,
      durM: 50,
    },
  ],
  example: true,
};

/**
 * The form is a list of flights (legs); a connecting flight leaves from where
 * the previous one landed, so its own `from` is ignored. Forms saved before
 * connections existed held one flight's fields at the top level.
 */
function loadForm() {
  const saved = store.get('form', {});
  if (Array.isArray(saved.legs) && saved.legs.length) {
    return { legs: saved.legs.slice(0, MAX_LEGS).map((l) => ({ ...LEG_FIELDS, ...l })), example: !!saved.example };
  }
  if (saved.from || saved.to) {
    const leg = Object.fromEntries(Object.keys(LEG_FIELDS).map((k) => [k, saved[k] ?? LEG_FIELDS[k]]));
    return { legs: [leg], example: !!saved.example };
  }
  return structuredClone(EXAMPLE);
}

const state = {
  tab: 'flight',
  form: loadForm(),
  settings: store.get('settings', DEFAULT_SETTINGS),
  plan: null,
  error: '',
  live: {
    stop: null,
    fix: null,
    fixAt: 0,
    message: '',
    result: null,
    resultKey: '',
    here: null,
    qibla: 0,
    compass: { mode: 'nose', stop: null, heading: null, sx: 0, sy: 0, accuracy: -1, trueNorth: false, message: '', frame: 0 },
  },
  reminders: store.get('reminders', { key: '', count: 0, late: false, label: '' }),
  reminderMsg: '',
};

const $app = document.getElementById('app');
const $tabs = document.getElementById('tabbar');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ——— computation ———
/** Turn one leg of the form into {from, to, depart, arrive}, or an error message. */
function readLeg(f, from) {
  const to = byCode(f.to);
  if (!from) return { error: `Pick a departure airport — "${f.from}" isn't in the list.` };
  if (!to) return { error: f.to ? `Pick an arrival airport — "${f.to}" isn't in the list.` : 'Pick the arrival airport.' };
  if (from.iata === to.iata) return { error: 'Departure and arrival are the same airport.' };
  if (!f.date || !f.time) return { error: 'Enter the departure date and time.' };
  const depart = zonedToUtc(f.date, f.time, from.tz);
  let arrive;
  if (f.mode === 'arrival') {
    if (!f.arrDate || !f.arrTime) return { error: 'Enter the arrival date and time, as printed on the ticket.' };
    arrive = zonedToUtc(f.arrDate, f.arrTime, to.tz);
  } else {
    arrive = depart + ((+f.durH || 0) * 60 + (+f.durM || 0)) * MIN;
  }
  const span = arrive - depart;
  if (span < 20 * MIN) {
    return {
      error:
        f.mode === 'arrival'
          ? 'Arrival is before (or right after) departure. Check the dates — arrival time is local time at the destination.'
          : 'Enter the flight time (hours and minutes).',
    };
  }
  if (span > 24 * HOUR) return { error: 'That flight is longer than 24 hours. Check the dates — arrival time is local time at the destination.' };
  return { leg: { from, to, depart, arrive } };
}

function recompute() {
  const forms = state.form.legs;
  state.plan = null;
  state.error = '';
  const legs = [];
  for (let i = 0; i < forms.length; i++) {
    const prefix = forms.length > 1 ? `Flight ${i + 1}: ` : '';
    const from = i === 0 ? byCode(forms[0].from) : legs[i - 1].to;
    const { leg, error } = readLeg(forms[i], from);
    if (error) {
      state.error = prefix + error;
      return;
    }
    const prev = legs[i - 1];
    if (prev) {
      const where = cityName(prev.to);
      if (leg.depart < prev.arrive + 10 * MIN) {
        state.error = `${prefix}It leaves ${where} before flight ${i} has landed there. Check the dates — each time is local time at that airport.`;
        return;
      }
      if (leg.depart - prev.arrive > 48 * HOUR) {
        state.error = `${prefix}That's more than 48 hours in ${where}. Plan a stay that long as two separate trips.`;
        return;
      }
    }
    legs.push(leg);
  }
  state.plan = { ...planTrip({ legs, settings: state.settings }), from: legs[0].from, to: legs[legs.length - 1].to, legs };
  state.live.result = null;
}

// Rough allowances at a connection: getting off the plane, and boarding before departure.
const DEPLANE = 15 * MIN;
const BOARDING = 30 * MIN;
// Prayer times that end this soon after take-off can't really be prayed on board (still climbing).
const CLIMB = 30 * MIN;
const TIGHT = 45 * MIN;

/**
 * Whether the chance to pray at a connecting airport is tight: little time between
 * getting off the plane and boarding, and no chance left on board afterwards.
 * Returns {usable, endsAfterTakeoff} (ms) or null.
 */
function tightness(overlap, windowEnd) {
  if (windowEnd > overlap.end + CLIMB) return null; // can still be prayed on the next flight
  const from = Math.max(overlap.from, overlap.start + DEPLANE);
  const to = Math.min(overlap.to, overlap.end - BOARDING);
  const usable = Math.max(0, to - from);
  return usable < TIGHT ? { usable, endsAfterTakeoff: windowEnd - overlap.end } : null;
}

/** One sentence on a tight prayer at a connection. */
function tightText(type, s) {
  const name = PRAYERS[type].en;
  const city = esc(cityName(s.airport));
  const ends =
    s.tight.endsAfterTakeoff > 0
      ? `${name} time ends ${fmtDuration(s.tight.endsAfterTakeoff)} after your next flight takes off`
      : `${name} time ends at ${fmtTime(s.to, s.airport.tz)}, before your next flight`;
  const left = s.tight.usable >= 5 * MIN ? `about ${fmtDuration(s.tight.usable)}` : 'almost no time';
  return `Tight in ${city}: ${ends}. After getting off the plane and before boarding, that leaves ${left} — pray as soon as you can after landing.`;
}

/** Time on the ground at each connection: {index, airport, start, end}. */
function layovers(plan) {
  return plan.legs.slice(0, -1).map((l, i) => ({ index: i, airport: l.to, start: l.arrive, end: plan.legs[i + 1].depart }));
}

const multi = (plan) => plan.legs.length > 1;
const routeCodes = (plan) => [plan.legs[0].from, ...plan.legs.map((l) => l.to)].map((a) => a.iata);

/**
 * Prayer windows (start → next boundary) and how each relates to the journey.
 * `ground` lists the parts of the window spent at a connecting airport.
 */
function windows(plan) {
  const main = plan.events.filter((e) => !e.note);
  const { depart, arrive } = plan.track;
  const stops = layovers(plan);
  const out = [];
  main.forEach((e, i) => {
    if (!PRAYER_TYPES.includes(e.type)) return;
    const end = main[i + 1];
    if (!end || end.time <= depart || e.time >= arrive) return;
    let relation;
    if (e.time >= depart && end.time <= arrive) relation = 'inside';
    else if (e.time < depart && end.time > arrive) relation = 'spans';
    else if (e.time < depart) relation = 'before';
    else relation = 'after';
    const overlaps = stops
      .map((s) => ({ ...s, from: Math.max(s.start, e.time), to: Math.min(s.end, end.time) }))
      .filter((s) => s.to > s.from);
    // A few minutes' overlap is no real chance to pray on the ground, so it isn't offered.
    const ground = overlaps.filter((s) => s.to - s.from >= 10 * MIN).map((s) => ({ ...s, tight: tightness(s, end.time) }));
    out.push({ start: e, end, relation, ground, touchesGround: overlaps.length > 0 });
  });
  return out;
}

// ——— formatting ———
const cityName = (a) => (a.city || a.name).replace(/\s*\(.*\)$/, '');
function where(p) {
  const n = nearest(p);
  const coords = `${Math.abs(p.lat).toFixed(1)}°${p.lat >= 0 ? 'N' : 'S'} ${Math.abs(p.lon).toFixed(1)}°${p.lon >= 0 ? 'E' : 'W'}`;
  if (!n) return coords;
  const place = `${cityName(n.airport)} (${n.airport.iata})`;
  return n.km < 15 ? `at ${place}` : `near ${place}, ${Math.round(n.km / 10) * 10} km`;
}
const feet = (m) => `${Math.round(m / FT / 100) * 100}`.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + ' ft';
function describeQibla(rel) {
  const a = Math.round(Math.abs(rel));
  if (a <= 5) return 'Straight ahead';
  if (a >= 175) return 'Straight behind';
  return `${a}° ${rel > 0 ? 'right' : 'left'} of the nose`;
}

/** Qibla dial; `rel` is degrees clockwise from the top of the dial, or null for no reading yet. */
function dial(rel, label, top = 'NOSE', glyph = 'plane') {
  const a = ((rel ?? 0) * Math.PI) / 180;
  const pt = (r) => [50 + r * Math.sin(a), 50 - r * Math.cos(a)].map((v) => v.toFixed(1));
  const [x1, y1] = pt(22);
  const [x2, y2] = pt(30);
  const [kx, ky] = pt(34);
  return `<svg class="dial" viewBox="0 0 100 100" role="img" aria-label="${esc(label)}">
    <circle class="ring" cx="50" cy="50" r="47"/>
    <text x="50" y="10" text-anchor="middle">${top}</text>
    ${glyph === 'none' ? '<circle class="plane" cx="50" cy="50" r="3"/>' : glyph === 'phone' ? '<rect class="plane" x="41" y="31" width="18" height="38" rx="4"/>' : `<path class="plane" d="M50 30c1.6 0 2.4 2.4 2.4 4.6V44l14.6 8.6v3.6l-14.6-4.4v10.4l4.6 3.6v3l-7-1.8-7 1.8v-3l4.6-3.6V51.8L33 56.2v-3.6L47.6 44v-9.4c0-2.2.8-4.6 2.4-4.6z"/>`}
    ${
      rel === null
        ? ''
        : `<line class="arrow" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>
    <rect class="kaaba" x="${kx - 5}" y="${ky - 5}" width="10" height="10" rx="1.5" transform="rotate(${rel.toFixed(1)} ${kx} ${ky})"/>`
    }
  </svg>`;
}

function clocks(ms, plan, here) {
  const one = (a) => `<div class="clock"><span class="t">${fmtTime(ms, a.tz)}</span><span class="z">${esc(cityName(a))} · ${fmtDay(ms, a.tz)}</span></div>`;
  const list = [plan.from, plan.to];
  if (here && !list.includes(here)) list.splice(1, 0, here);
  return `<div class="clocks${list.length > 2 ? ' three' : ''}">${list.map(one).join('')}</div>`;
}

/** The connecting airport an event falls at, if it's during a layover. */
const layoverAt = (e, plan) => (e.position.layover === undefined ? null : plan.legs[e.position.layover].to);

/** Qibla for an event: relative to the nose in the air, from north on the ground. */
function eventQibla(e) {
  if (e.position.phase === 'ground') {
    const text = `${Math.round(e.qibla)}° from true north`;
    return { text, dial: dial(norm180(e.qibla), `Qibla ${text}`, 'N', 'none') };
  }
  const text = describeQibla(e.qiblaRelative);
  return { text, dial: dial(e.qiblaRelative, `Qibla ${text}`) };
}

/** Where in the journey an event falls, for the timeline. */
function journeyLine(e, plan) {
  const stop = layoverAt(e, plan);
  if (stop) {
    const l = plan.legs[e.position.layover];
    const next = plan.legs[e.position.layover + 1];
    return ['On the ground', `Layover in ${esc(cityName(stop))} · ${fmtDuration(e.time - l.arrive)} after landing · ${fmtDuration(next.depart - e.time)} to take-off`];
  }
  if (!multi(plan)) return ['In flight', `${fmtDuration(e.time - plan.track.depart)} after take-off · ${fmtDuration(plan.track.arrive - e.time)} to go`];
  const l = plan.legs[e.position.leg];
  return ['In flight', `${l.from.iata} → ${l.to.iata} · ${fmtDuration(e.time - l.depart)} after take-off · ${fmtDuration(l.arrive - e.time)} to landing`];
}

const NOTE_TEXT = {
  reappears: ['Sun visible again', 'From the climbing aircraft the sun is back above the horizon. It had already set, so Maghrib time had begun.'],
  'sets-again': ['Sun sets again', 'The sun drops below the horizon once more as seen from the aircraft.'],
  dips: ['Sun dips below the horizon', 'As the aircraft descends the risen sun disappears for a few minutes. Sunrise already happened, so Fajr time had ended.'],
  'rises-again': ['Sun rises again', 'The sun comes back into view lower down.'],
  repeat: ['Threshold crossed again', 'Caused by the aircraft’s motion; this is not a new prayer time.'],
};

/**
 * Sunrise is not a prayer: it is when Fajr time ends. A short, muted line, so it
 * isn't mistaken for a prayer time.
 */
function sunriseItem(e, plan) {
  const stop = layoverAt(e, plan);
  const zones = [...(stop ? [stop] : []), plan.from, plan.to].filter((a, i, all) => all.indexOf(a) === i);
  const times = zones.map((a) => `${fmtTime(e.time, a.tz)} ${esc(cityName(a))}`).join(' · ');
  const [, phaseText] = journeyLine(e, plan);
  return `<li class="tl boundary"><span class="node"></span><div class="ev">
    <div class="ep-line"><strong>Fajr ends · Sunrise <span class="ev-ar" lang="ar">${PRAYERS.sunrise.ar}</span></strong></div>
    <p class="note">${times}<br>${phaseText}</p></div></li>`;
}

function eventItem(e, plan) {
  if (e.note) {
    const [title, text] = NOTE_TEXT[e.note];
    return `<li class="tl info"><span class="node"></span><div class="ev">
      <div class="ep-line"><strong style="font-size:var(--step-0)">${title}</strong><span>${fmtTime(e.time, plan.from.tz)} ${esc(cityName(plan.from))} · ${fmtTime(e.time, plan.to.tz)} ${esc(cityName(plan.to))}</span></div>
      <p class="note">${text}</p></div></li>`;
  }
  if (e.type === 'sunrise') return sunriseItem(e, plan);
  const p = PRAYERS[e.type];
  const chips = [];
  if (e.type === 'fajr') {
    // Say how long Fajr lasts here, so the Sunrise entry isn't needed to find its end.
    const sunrise = plan.events.find((x) => x.type === 'sunrise' && !x.note && x.time > e.time);
    if (sunrise) chips.push(`<span class="chip">Lasts ${fmtDuration(sunrise.time - e.time)}, until sunrise</span>`);
  }
  if (e.rule === 'highLatitude') chips.push('<span class="chip warn">Estimated · high-latitude rule</span>');
  if (e.rule === 'interval') chips.push(`<span class="chip">${METHODS[state.settings.method].ishaMinutes} min after Maghrib</span>`);
  const stop = layoverAt(e, plan);
  if (stop) chips.push(`<span class="chip">On the ground · ${esc(stop.iata)}</span>`);
  const [phaseLabel, phaseText] = journeyLine(e, plan);
  const q = eventQibla(e);
  return `<li class="tl prayer"><span class="node"></span><article class="ev">
    <div class="ev-head"><h3 class="ev-name">${p.en}</h3><span class="ev-ar" lang="ar">${p.ar}</span>${chips.join('')}</div>
    ${clocks(e.time, plan, stop)}
    <div class="ev-meta">
      <dl>
        <dt>${phaseLabel}</dt><dd>${phaseText}</dd>
        <dt>Position</dt><dd>${esc(where(e.position))}</dd>
        ${stop ? '' : `<dt>Altitude</dt><dd>${feet(e.position.altitudeM)}</dd>`}
        <dt>Qibla</dt><dd>${q.text}</dd>
      </dl>
      ${q.dial}
    </div>
  </article></li>`;
}

function endpointItem(kind, plan) {
  const isDep = kind === 'depart';
  const a = isDep ? plan.from : plan.to;
  const t = isDep ? plan.track.depart : plan.track.arrive;
  let callout = '';
  if (isDep) {
    const cur = plan.atDeparture;
    if (cur?.type) {
      const next = nextEvent(plan.events, t);
      callout = `<div class="callout"><b>${PRAYERS[cur.type].en} time at take-off</b>Began ${fmtTime(cur.since.time, a.tz)} in ${esc(cityName(a))}${next ? `, lasts until ${PRAYERS[next.type].en.toLowerCase()} at ${fmtTime(next.time, a.tz)} (${fmtDuration(next.time - t)} after take-off)` : ''}.</div>`;
    } else if (cur) {
      const next = nextEvent(plan.events, t);
      callout = `<div class="callout"><b>No prayer due at take-off</b>After sunrise${next ? `; ${PRAYERS[next.type].en} begins ${fmtDuration(next.time - t)} into the flight` : ''}.</div>`;
    }
  } else if (plan.afterArrival) {
    const n = plan.afterArrival;
    const cur = currentPrayer(plan.events, t);
    const now = cur?.type ? `${PRAYERS[cur.type].en} time when you land. ` : '';
    callout = `<div class="callout"><b>${now ? esc(now) : 'After landing'}</b>${PRAYERS[n.type].en} begins ${fmtTime(n.time, a.tz)} in ${esc(cityName(a))} (${fmtDuration(n.time - t)} after landing).</div>`;
  }
  return `<li class="tl endpoint"><span class="node"></span><div class="ev">
    <div class="ep-line"><strong>${isDep ? 'Take-off' : 'Landing'} · ${a.iata}</strong><span>${fmtTime(t, a.tz)} ${fmtDay(t, a.tz)} local</span></div>
    ${callout}</div></li>`;
}

/** Landing at, and take-off from, a connecting airport. */
function connectionItems(stop, plan, wins) {
  const a = stop.airport;
  const next = plan.legs[stop.index + 1];
  const tight = wins.flatMap((w) => w.ground.filter((g) => g.index === stop.index && g.tight).map((g) => tightText(w.start.type, g)));
  const landing = `<li class="tl endpoint"><span class="node"></span><div class="ev">
    <div class="ep-line"><strong>Landing · ${a.iata}</strong><span>${fmtTime(stop.start, a.tz)} ${fmtDay(stop.start, a.tz)} local</span></div>
    <div class="callout"><b>Layover in ${esc(cityName(a))} · ${fmtDuration(stop.end - stop.start)}</b>On the ground, prayer times are ${esc(cityName(a))}’s ordinary times.</div>
    ${tight.map((t) => `<div class="callout warn" role="note">${t}</div>`).join('')}</div></li>`;
  const takeoff = `<li class="tl endpoint"><span class="node"></span><div class="ev">
    <div class="ep-line"><strong>Take-off · ${a.iata} → ${next.to.iata}</strong><span>${fmtTime(stop.end, a.tz)} ${fmtDay(stop.end, a.tz)} local</span></div></div></li>`;
  return [
    { time: stop.start, order: 0, html: landing },
    { time: stop.end, order: 2, html: takeoff },
  ];
}

/** Everything on the timeline in time order. */
function timelineItems(plan) {
  const items = plan.inFlight.map((e) => ({ time: e.time, order: 1, html: eventItem(e, plan) }));
  const wins = windows(plan);
  for (const stop of layovers(plan)) items.push(...connectionItems(stop, plan, wins));
  items.sort((a, b) => a.time - b.time || a.order - b.order);
  return [endpointItem('depart', plan), ...items.map((i) => i.html), endpointItem('arrive', plan)].join('');
}

// ——— chart: sun elevation seen from the aircraft ———
function chartSvg(plan, width) {
  const W = Math.max(280, Math.round(width));
  const H = 190;
  const m = { l: 36, r: 10, t: 34, b: 24 };
  const { depart, arrive } = plan.track;
  const s = plan.samples;
  const alts = s.map((d) => d.altitude);
  const lo = Math.max(-90, Math.min(-22, Math.min(...alts) - 3));
  const hi = Math.min(90, Math.max(12, Math.max(...alts) + 6));
  const x = (t) => m.l + ((t - depart) / (arrive - depart)) * (W - m.l - m.r);
  const y = (v) => m.t + ((hi - v) / (hi - lo)) * (H - m.t - m.b);
  const line = (key) => s.map((d, i) => `${i ? 'L' : 'M'}${x(d.t).toFixed(1)} ${y(d[key]).toFixed(1)}`).join('');

  const hrs = (arrive - depart) / HOUR;
  const every = hrs <= 4 ? 1 : hrs <= 8 ? 2 : hrs <= 14 ? 3 : 4;
  let ticks = '';
  for (let h = 0; h <= hrs + 1e-9; h += every) {
    const tx = x(depart + h * HOUR);
    ticks += `<line x1="${tx}" x2="${tx}" y1="${H - m.b}" y2="${H - m.b + 4}" stroke="var(--line)"/><text x="${tx}" y="${H - 6}" text-anchor="middle">${h}h</text>`;
  }
  const yTicks = [0, -18, 30, 60].filter((v) => v > lo && v < hi);
  const grid = yTicks
    .map((v) => `<line x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)" stroke-width="1"/><text x="${m.l - 6}" y="${y(v) + 3}" text-anchor="end">${v === 0 ? '0' : v}°</text>`)
    .join('');

  const band = (top, bottom, color, opacity, label) => {
    const y1 = y(Math.min(hi, top));
    const y2 = y(Math.max(lo, bottom));
    if (y2 - y1 <= 0) return '';
    const text = y2 - y1 > 14 ? `<text class="band-lbl" x="${W - m.r - 6}" y="${y1 + 12}" text-anchor="end">${label}</text>` : '';
    return `<rect x="${m.l}" y="${y1}" width="${W - m.l - m.r}" height="${y2 - y1}" fill="${color}" fill-opacity="${opacity}"/>${text}`;
  };

  // Markers and labels for prayer boundaries during the flight; stagger labels that would collide.
  const marks = plan.inFlight.filter((e) => !e.note);
  let lastTopX = -Infinity;
  const markers = marks
    .map((e) => {
      const mx = x(e.time);
      const my = y(Math.max(lo, Math.min(hi, e.sun.altitude)));
      const row = mx - lastTopX > 56 ? 0 : 1;
      if (row === 0) lastTopX = mx;
      const ly = row === 0 ? 11 : 24;
      const anchor = mx < m.l + 24 ? 'start' : mx > W - m.r - 24 ? 'end' : 'middle';
      return `<line x1="${mx}" x2="${mx}" y1="${ly + 4}" y2="${my}" stroke="var(--faint)" stroke-dasharray="2 3"/>
        <circle cx="${mx}" cy="${my}" r="4.5" fill="var(--accent)" stroke="var(--surface)" stroke-width="2"/>
        <text class="lbl" x="${mx}" y="${ly}" text-anchor="${anchor}">${PRAYERS[e.type].en}</text>`;
    })
    .join('');

  const ground = layovers(plan)
    .map((st) => {
      const x1 = x(st.start);
      const x2 = x(st.end);
      const label = x2 - x1 > 26 ? `<text class="band-lbl" x="${(x1 + x2) / 2}" y="${H - m.b - 6}" text-anchor="middle">${st.airport.iata}</text>` : '';
      return `<rect class="layover" x="${x1}" y="${m.t}" width="${x2 - x1}" height="${H - m.t - m.b}"/>${label}`;
    })
    .join('');

  return `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Sun elevation seen from the aircraft over the ${multi(plan) ? 'journey' : 'flight'}">
    ${band(hi, -0.833, 'var(--day)', 0.55, 'Day')}
    ${band(-0.833, -18, 'var(--twilight)', 0.55, 'Twilight')}
    ${band(-18, lo, 'var(--night)', 0.28, 'Night')}
    ${ground}
    ${grid}
    <path d="${line('horizon')}" fill="none" stroke="var(--horizon)" stroke-width="1.25" stroke-dasharray="4 3"/>
    <path d="${line('altitude')}" fill="none" stroke="var(--sun)" stroke-width="2" stroke-linejoin="round"/>
    <line x1="${m.l}" x2="${W - m.r}" y1="${H - m.b}" y2="${H - m.b}" stroke="var(--line)"/>
    ${ticks}${markers}
    <g class="cursor" hidden><line y1="${m.t}" y2="${H - m.b}" stroke="var(--ink)" stroke-width="1"/><circle r="4" fill="var(--sun)" stroke="var(--surface)" stroke-width="2"/></g>
  </svg>`;
}

function attachChart(container, plan) {
  const svg = container.querySelector('svg');
  const tip = container.querySelector('.tip');
  if (!svg) return;
  const vb = svg.viewBox.baseVal;
  const m = { l: 36, r: 10, t: 34, b: 24 };
  const { depart, arrive } = plan.track;
  const s = plan.samples;
  const alts = s.map((d) => d.altitude);
  const lo = Math.max(-90, Math.min(-22, Math.min(...alts) - 3));
  const hi = Math.min(90, Math.max(12, Math.max(...alts) + 6));
  const cursor = svg.querySelector('.cursor');
  const move = (ev) => {
    const r = svg.getBoundingClientRect();
    const px = ((ev.clientX - r.left) / r.width) * vb.width;
    const f = Math.min(1, Math.max(0, (px - m.l) / (vb.width - m.l - m.r)));
    const d = s[Math.round(f * (s.length - 1))];
    const cx = m.l + ((d.t - depart) / (arrive - depart)) * (vb.width - m.l - m.r);
    const cy = m.t + ((hi - d.altitude) / (hi - lo)) * (vb.height - m.t - m.b);
    cursor.hidden = false;
    cursor.querySelector('line').setAttribute('x1', cx);
    cursor.querySelector('line').setAttribute('x2', cx);
    cursor.querySelector('circle').setAttribute('cx', cx);
    cursor.querySelector('circle').setAttribute('cy', Math.max(m.t, Math.min(vb.height - m.b, cy)));
    tip.hidden = false;
    tip.style.left = `${Math.min(Math.max((cx / vb.width) * r.width, 80), r.width - 80)}px`;
    tip.style.top = `${(m.t / vb.height) * r.height}px`;
    const alt = d.altitude.toFixed(1).replace('-', '−');
    tip.innerHTML = `+${fmtDuration(d.t - depart)}<br>${fmtTime(d.t, plan.from.tz)} ${esc(plan.from.iata)} · ${fmtTime(d.t, plan.to.tz)} ${esc(plan.to.iata)}<br>Sun ${alt}°`;
  };
  const leave = () => {
    cursor.hidden = true;
    tip.hidden = true;
  };
  svg.addEventListener('pointermove', move);
  svg.addEventListener('pointerdown', move);
  svg.addEventListener('pointerleave', leave);
}

// ——— views ———
const masthead = () => `<header class="masthead"><h1 class="brand">Salah Aloft<small lang="ar">صلاة</small></h1><span class="offline">Works offline</span></header>`;

/** Form fields are addressed as "<leg>.<field>", e.g. "1.durH". */
function field(key) {
  const [i, name] = key.split('.');
  return state.form.legs[+i]?.[name] ?? '';
}

function airportField(key, label) {
  const value = field(key);
  const a = byCode(value);
  return `<label class="field" for="f-${key}"><span>${label}</span>
    <input id="f-${key}" class="code" data-key="${key}" data-airport value="${esc(value)}" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="40" enterkeyhint="next">
    <span class="hint" id="h-${key}">${a ? esc(`${cityName(a)} · ${a.name}`) : 'Code or city'}</span>
    <ul class="suggest" id="s-${key}" hidden></ul></label>`;
}

/** Where a connecting flight leaves from: the previous flight's destination. */
function viaText(i) {
  const a = byCode(state.form.legs[i - 1].to);
  return a ? `from ${a.iata} · ${cityName(a)}` : 'from the previous flight’s arrival airport';
}

function timesFields(i) {
  const f = state.form.legs[i];
  const dur = f.mode === 'duration';
  const k = (name) => `${i}.${name}`;
  const input = (name, label, attrs) =>
    `<label class="field" for="f-${k(name)}"><span>${label}</span><input id="f-${k(name)}" ${attrs} data-key="${k(name)}" value="${esc(f[name])}"></label>`;
  return `<div class="row tight">
      ${input('date', 'Departure date', 'type="date"')}
      ${input('time', 'Time (local)', 'type="time"')}
    </div>
    <div class="segmented" role="group" aria-label="How to enter the arrival">
      <button type="button" data-action="mode" data-leg="${i}" data-mode="duration" aria-pressed="${dur}">Flight time</button>
      <button type="button" data-action="mode" data-leg="${i}" data-mode="arrival" aria-pressed="${!dur}">Arrival time</button>
    </div>
    ${
      dur
        ? `<div class="row tight">
      ${input('durH', 'Hours', 'type="number" inputmode="numeric" min="0" max="23"')}
      ${input('durM', 'Minutes', 'type="number" inputmode="numeric" min="0" max="59"')}</div>`
        : `<div class="row tight">
      ${input('arrDate', 'Arrival date', 'type="date"')}
      ${input('arrTime', 'Time (local)', 'type="time"')}</div>`
    }`;
}

function flightForm() {
  const legs = state.form.legs;
  const first = legs.length === 1
    ? `<div class="route-inputs">${airportField('0.from', 'From')}<button class="swap" type="button" data-action="swap" aria-label="Swap airports">⇄</button>${airportField('0.to', 'To')}</div>`
    : `<div class="leg-head"><h3>Flight 1</h3></div>
    <div class="row tight">${airportField('0.from', 'From')}${airportField('0.to', 'To')}</div>`;
  const connections = legs
    .slice(1)
    .map((_, j) => {
      const i = j + 1;
      return `<div class="leg">
      <div class="leg-head"><h3>Flight ${i + 1} <span class="via" id="via-${i}">${esc(viaText(i))}</span></h3>
        <button class="link-btn" type="button" data-action="remove-leg" data-leg="${i}">Remove</button></div>
      ${airportField(`${i}.to`, 'To')}
      ${timesFields(i)}</div>`;
    })
    .join('');
  return `<section class="panel" aria-labelledby="plan-h">
    <h2 id="plan-h">${legs.length > 1 ? 'Your journey' : 'Your flight'}</h2>
    ${first}
    ${timesFields(0)}
    ${connections}
    ${legs.length < MAX_LEGS ? '<button class="btn ghost" type="button" data-action="add-leg">+ Add connecting flight</button>' : ''}
  </section>
  <div id="results" aria-live="polite"></div>`;
}

/** One line on how a prayer window falls across the journey. */
function relationText(w, p) {
  const trip = multi(p) ? 'journey' : 'flight';
  const g = w.ground;
  const onGround = g.map((s) => `on the ground in ${esc(cityName(s.airport))} ${fmtTime(s.from, s.airport.tz)}–${fmtTime(s.to, s.airport.tz)} local`);
  // Whole window during one layover: an ordinary prayer at the airport.
  if (g.length === 1 && g[0].from === w.start.time && g[0].to === w.end.time) {
    return `Whole window is during your layover — pray at the airport in ${esc(cityName(g[0].airport))} (${fmtTime(w.start.time, g[0].airport.tz)}–${fmtTime(w.end.time, g[0].airport.tz)} local)`;
  }
  let text;
  if (w.relation === 'inside') {
    text = w.touchesGround
      ? `Whole window is during the ${trip} (${fmtTime(w.start.time, p.from.tz)}–${fmtTime(w.end.time, p.from.tz)} ${esc(cityName(p.from))} time)`
      : `Whole window is in the air — pray on board (${fmtTime(w.start.time, p.from.tz)}–${fmtTime(w.end.time, p.from.tz)} ${esc(cityName(p.from))} time)`;
  } else if (w.relation === 'before') text = `Began before take-off; ends ${fmtDuration(w.end.time - p.track.depart)} into the ${trip}`;
  else if (w.relation === 'after') text = `Begins ${g.length ? `during the ${trip}` : 'in the air'}; lasts until ${fmtDuration(w.end.time - p.track.arrive)} after landing`;
  else text = `In effect for the whole ${trip}`;
  return g.length ? `${text}. Can be prayed ${onGround.join(', and ')}` : text;
}

function results() {
  if (state.error) return `<section class="panel"><p class="error" role="alert">${esc(state.error)}</p></section>`;
  const plan = state.plan;
  if (!plan) return '';
  const { depart, arrive } = plan.track;
  const ws = windows(plan);
  const glance = ws.length
    ? `<ul class="prose" style="padding-left:18px;margin:0">${ws
        .map(
          (w) =>
            `<li><strong>${PRAYERS[w.start.type].en}</strong> — ${relationText(w, plan)}${w.ground
              .filter((g) => g.tight)
              .map((g) => `<span class="tight">${tightText(w.start.type, g)}</span>`)
              .join('')}</li>`,
        )
        .join('')}</ul>`
    : `<p class="prose">No prayer time falls within this ${multi(plan) ? 'journey' : 'flight'}.</p>`;
  const items = timelineItems(plan);
  return `
  <section class="panel summary" aria-label="Flight summary">
    ${state.form.example ? '<span class="example-tag">Example flight — enter yours above</span>' : ''}
    <div class="route">${routeCodes(plan).join('<i></i>')}</div>
    <div class="cities">${[plan.legs[0].from, ...plan.legs.map((l) => l.to)].map((a) => `<span>${esc(cityName(a))}</span>`).join('')}</div>
    <div class="facts"><span><b>${fmtDuration(plan.track.airMs)}</b> in the air</span>${layovers(plan)
      .map((st) => `<span><b>${fmtDuration(st.end - st.start)}</b> in ${esc(cityName(st.airport))}</span>`)
      .join('')}<span><b>${Math.round(plan.track.distanceKm).toLocaleString()}</b> km</span><span><b>${METHODS[state.settings.method].name}</b></span></div>
  </section>
  <section class="panel" aria-labelledby="glance-h"><h2 id="glance-h">Prayers during this ${multi(plan) ? 'journey' : 'flight'}</h2>${glance}</section>
  ${remindersPanel(plan)}
  <section class="panel" aria-labelledby="sun-h">
    <h2 id="sun-h">Sun seen from your seat</h2>
    <div class="chart" id="chart">${chartSvg(plan, 500)}<div class="tip" hidden></div></div>
    <div class="legend"><span><i style="height:2px;background:var(--sun)"></i>Sun elevation</span><span><i style="height:0;border-top:1.5px dashed var(--horizon)"></i>Horizon from the aircraft</span><span><i style="background:var(--day);opacity:.8"></i>Day</span><span><i style="background:var(--twilight)"></i>Twilight</span><span><i style="background:var(--night);opacity:.5"></i>Night</span></div>
  </section>
  <section class="panel" aria-labelledby="tl-h"><h2 id="tl-h">Timeline</h2><ol class="timeline">${items}</ol></section>
  <p class="status">Assumes a great-circle route at steady speed and ${feet(state.settings.cruiseM)} cruise. Real routes can shift times by a few minutes — use Live on board for the exact position.</p>`;
}

/** Identifies a planned flight and the settings that shaped its times. */
function planKey(plan) {
  const s = state.settings;
  const legs = plan.legs.map((l) => `${l.from.iata}-${l.to.iata}-${l.depart}-${l.arrive}`);
  return [...legs, s.method, s.asr, s.highLatitude, s.visibleHorizon, s.cruiseM].join('|');
}

/** Notifications for this flight: each prayer time beginning in the air, and 15 minutes before one ends. */
function buildReminders(plan, now) {
  const out = [];
  const add = (at, title, body) => at > now + 30000 && out.push({ at, title, body });
  for (const e of plan.inFlight) {
    if (e.note || !PRAYER_TYPES.includes(e.type)) continue;
    const stop = layoverAt(e, plan);
    add(
      e.time,
      `${PRAYERS[e.type].en} time has begun`,
      stop ? `You’re on the ground in ${cityName(stop)} · Qibla ${eventQibla(e).text}` : `Qibla ${describeQibla(e.qiblaRelative).toLowerCase()} · ${where(e.position)}`,
    );
  }
  for (const w of windows(plan)) {
    for (const g of w.ground.filter((g) => g.tight)) {
      add(g.start, `Pray ${PRAYERS[w.start.type].en} now in ${cityName(g.airport)}`, tightText(w.start.type, g).replace(/^Tight in [^:]+: /, ''));
    }
    if (w.relation !== 'inside' && w.relation !== 'before') continue;
    const at = w.end.time - 15 * MIN;
    if (at <= Math.max(w.start.time, plan.track.depart)) continue;
    add(
      at,
      `${PRAYERS[w.start.type].en} time ends in 15 minutes`,
      `It ends at ${fmtTime(w.end.time, plan.from.tz)} ${cityName(plan.from)} time (${fmtTime(w.end.time, plan.to.tz)} ${cityName(plan.to)}).`,
    );
  }
  return out.sort((a, b) => a.at - b.at).map((n, i) => ({ ...n, id: 1000 + i }));
}

function remindersPanel(plan) {
  if (!reminders) return '';
  const r = state.reminders;
  const upcoming = buildReminders(plan, Date.now()).length;
  let body;
  if (r.count && r.key === planKey(plan)) {
    body = `<p class="status"><b>${r.count} reminder${r.count === 1 ? '' : 's'} set</b> for this flight.${
      r.late ? ' Android may deliver them a few minutes late: allow “Alarms & reminders” for Salah Aloft in your phone’s settings, then set them again.' : ''
    }</p><button class="btn ghost" type="button" data-action="remind-cancel">Cancel reminders</button>`;
  } else if (!upcoming) {
    body = `<p class="status">No prayer times are still to come on this ${multi(plan) ? 'journey' : 'flight'}.</p>`;
  } else {
    body = `${r.count ? `<p class="status">Reminders are set for another flight (${esc(r.label)}). Setting these replaces them.</p>` : ''}
      <button class="btn" type="button" data-action="remind">Remind me during this ${multi(plan) ? 'journey' : 'flight'}</button>`;
  }
  return `<section class="panel" aria-labelledby="rem-h"><h2 id="rem-h">Reminders</h2>
    <p class="prose">An alert when each prayer time begins during the ${multi(plan) ? 'journey' : 'flight'}, and 15 minutes before one ends. They work in airplane mode. If a departure time changes, update the ${multi(plan) ? 'flights' : 'flight'} above and set them again.</p>
    ${body}${state.reminderMsg ? `<p class="status" role="status">${esc(state.reminderMsg)}</p>` : ''}</section>`;
}

async function setReminders() {
  const plan = state.plan;
  state.reminderMsg = '';
  try {
    const result = await reminders.schedule(buildReminders(plan, Date.now()));
    if (result.denied) {
      state.reminderMsg = 'Notifications are off for Salah Aloft. Turn them on in your phone’s settings, then try again.';
    } else {
      state.reminders = { key: planKey(plan), count: result.scheduled, late: result.late, label: routeCodes(plan).join(' → ') };
      store.set('reminders', state.reminders);
    }
  } catch (err) {
    state.reminderMsg = `Couldn’t set reminders: ${err?.message ?? err}`;
  }
  renderResults();
}

async function cancelReminders() {
  state.reminderMsg = '';
  try {
    await reminders.clear();
    state.reminders = { key: '', count: 0, late: false, label: '' };
    store.set('reminders', state.reminders);
  } catch (err) {
    state.reminderMsg = `Couldn’t cancel reminders: ${err?.message ?? err}`;
  }
  renderResults();
}

function renderResults() {
  const el = document.getElementById('results');
  if (!el) return;
  el.innerHTML = results();
  const chart = document.getElementById('chart');
  if (chart && state.plan) {
    chart.innerHTML = `${chartSvg(state.plan, chart.clientWidth || 500)}<div class="tip" hidden></div>`;
    attachChart(chart, state.plan);
  }
}

function liveView() {
  const plan = state.plan;
  if (!plan) return `<section class="panel"><p class="prose">Enter a flight first — Live follows the flight you planned.</p></section>`;
  const now = Date.now();
  const L = state.live;
  const fresh = L.fix && now - L.fixAt < 3 * MIN;
  const { depart, arrive } = plan.track;
  // Where the schedule puts us: before take-off, in the air on a leg, at a connection, or landed.
  const sched = plan.track.at(now);
  const stop = sched.layover === undefined ? null : layovers(plan)[sched.layover];
  const schedGround = now <= depart || now >= arrive || !!stop;
  // A fix moving at airliner speed or height means airborne, whatever the schedule says (delays).
  const airborneFix = fresh && (L.fix.speed > 50 || L.fix.altitudeM > 1500);
  const onGround = !airborneFix && schedGround;
  // The leg we're on, or the next one if we're waiting for it.
  const legIndex = stop ? stop.index + 1 : now <= depart ? 0 : sched.leg ?? plan.legs.length - 1;
  const leg = plan.legs[Math.min(legIndex, plan.legs.length - 1)];
  let events = plan.events;
  let here;
  let source;
  let landing = leg.arrive;
  if (!onGround && fresh) {
    const key = `${L.fixAt}|${legIndex}`;
    if (L.resultKey !== key) {
      L.result = planFromFix({ plan, fix: L.fix, now, settings: state.settings, legIndex });
      L.resultKey = key;
    }
    events = L.result.events;
    here = L.result.here;
    landing = L.result.arrive;
  } else if (!onGround) {
    here = locate(plan.track, { time: now }).position;
  } else {
    here = fresh ? { lat: L.fix.lat, lon: L.fix.lon, altitudeM: 0, heading: 0 } : locate(plan.track, { time: now }).position;
    // On the ground: times for the airport you're at (the plan only covers a day either side
    // of the journey). Before the next take-off, what comes after it still follows the flights.
    const still = { at: () => ({ lat: here.lat, lon: here.lon, altitudeM: 0, heading: 0 }) };
    const ground = computeEvents(still, now - 30 * HOUR, now + 30 * HOUR, state.settings);
    const nextDepart = plan.legs.find((l) => l.depart > now)?.depart;
    events = nextDepart ? ground.filter((e) => e.time <= nextDepart).concat(plan.events.filter((e) => e.time > nextDepart)) : ground;
  }
  if (fresh) source = `GPS · ±${Math.round(L.fix.accuracy ?? 0)} m · ${Math.round((now - L.fixAt) / 1000)} s ago`;
  else if (now < depart) source = 'Before take-off — times from your flight plan';
  else if (now > arrive) source = multi(plan) ? 'Journey complete' : 'Flight has landed';
  else if (stop) source = `On the ground in ${cityName(stop.airport)} — times from your flight plan`;
  else source = 'Estimated from the schedule';
  const cur = currentPrayer(events, now);
  const next = nextEvent(events, now);
  const qibla = qiblaBearing(here);
  // On the ground the aircraft's nose means nothing yet, so point relative to north.
  const rel = onGround ? norm180(qibla) : norm180(qibla - here.heading);
  const direction = onGround ? `${Math.round(qibla)}° from true north` : describeQibla(rel);
  L.here = here;
  L.qibla = qibla;
  const phone = compass && L.compass.mode === 'phone';
  const title = cur?.type ? `${PRAYERS[cur.type].en} time<span class="ev-ar" lang="ar">${PRAYERS[cur.type].ar}</span>` : 'No prayer due now';
  const since = cur?.type ? `Began ${fmtDuration(now - cur.since.time)} ago` : '';
  let phase;
  if (now < depart && onGround) phase = `Take-off in ${fmtDuration(depart - now)}`;
  else if (now > arrive && onGround) phase = `Landed ${fmtDuration(now - arrive)} ago`;
  else if (stop && onGround) phase = `Layover in ${esc(cityName(stop.airport))} · take-off in ${fmtDuration(Math.max(0, stop.end - now))}`;
  else phase = `${multi(plan) ? `${leg.from.iata} → ${leg.to.iata} · ` : ''}${fmtDuration(Math.max(0, landing - now))} to landing`;
  return `
  <section class="panel live-now" aria-live="polite">
    <span class="eyebrow">${routeCodes(plan).map(esc).join(' → ')} · ${phase}</span>
    <p class="big">${title}</p>
    ${since ? `<span class="status">${since}</span>` : ''}
    ${next ? `<span class="countdown">${PRAYERS[next.type].en} in ${fmtDuration(next.time - now)} · ${[...(stop && onGround ? [stop.airport] : []), plan.from, plan.to].map((a) => `${fmtTime(next.time, a.tz)} ${esc(a.iata)}`).join(' / ')}</span>` : ''}
  </section>
  <section class="panel">
    <h2>Qibla ${onGround ? 'from the airport' : 'from your seat'}</h2>
    ${
      compass
        ? `<div class="segmented" role="group" aria-label="Point the Qibla relative to">
      <button type="button" data-action="compass" data-mode="nose" aria-pressed="${!phone}">${onGround ? 'North' : 'Aircraft nose'}</button>
      <button type="button" data-action="compass" data-mode="phone" aria-pressed="${phone}">Phone compass</button></div>`
        : ''
    }
    <div class="live-grid">
      <div id="live-dial">${phone ? compassDial() : dial(rel, `Qibla ${direction}`, onGround ? 'N' : 'NOSE')}</div>
      <dl>
        <div><dt>Direction</dt><dd id="live-dir">${phone ? compassDirection() : direction}</dd></div>
        ${onGround || phone ? '' : `<div><dt>Compass</dt><dd>Qibla ${Math.round(qibla)}° · heading ${Math.round(here.heading)}°</dd></div>`}
        <div><dt>Position</dt><dd>${esc(where(here))}</dd></div>
        <div><dt>Altitude</dt><dd>${feet(here.altitudeM ?? 0)}${fresh && L.fix.speed ? ` · ${Math.round(L.fix.speed * 1.944)} kt` : ''}</dd></div>
      </dl>
    </div>
    ${
      phone
        ? `<p class="status" id="compass-status">${esc(compassStatus())}</p>
    ${onGround ? '' : `<div class="callout"><b>Cross-check with the nose</b>Inside an aircraft a phone compass can be off by tens of degrees. From the aircraft’s course, the Qibla is ${describeQibla(rel).toLowerCase()}.</div>`}`
        : `<p class="status">${esc(source)}</p>`
    }
  </section>
  <section class="panel">
    <h2>Position source</h2>
    <p class="prose">Phones keep their GPS working in airplane mode. Sit by a window for a fix; it can take a few minutes the first time.</p>
    ${L.stop ? '<button class="btn ghost" type="button" data-action="gps-stop">Stop using GPS</button>' : '<button class="btn" type="button" data-action="gps-start">Use phone GPS</button>'}
    ${L.message ? `<p class="status" role="status">${esc(L.message)}</p>` : ''}
  </section>`;
}

// ——— phone compass ———
function phoneRelative() {
  const C = state.live.compass;
  return C.heading === null ? null : norm180(state.live.qibla - C.heading);
}

function compassDirection() {
  const rel = phoneRelative();
  if (rel === null) return 'Reading the compass…';
  const a = Math.round(Math.abs(rel));
  if (a <= 5) return 'Straight ahead of your phone';
  if (a >= 175) return 'Straight behind your phone';
  return `${a}° ${rel > 0 ? 'right' : 'left'} of your phone’s top`;
}

function compassStatus() {
  const C = state.live.compass;
  if (C.message) return C.message;
  if (C.heading === null) return 'Hold the phone flat with its top pointing ahead.';
  const north = C.trueNorth ? '' : ' · magnetic north';
  return C.accuracy < 0 || C.accuracy > 30
    ? `Low accuracy — move the phone in a figure-8 to calibrate${north}`
    : `Hold the phone flat · compass ±${Math.round(C.accuracy)}°${north}`;
}

function compassDial() {
  const rel = phoneRelative();
  return rel === null
    ? `<div style="opacity:.35">${dial(null, 'Reading the compass', 'PHONE', 'phone')}</div>`
    : dial(rel, `Qibla ${compassDirection()}`, 'PHONE', 'phone');
}

function paintCompass() {
  const el = document.getElementById('live-dial');
  if (!el || state.live.compass.mode !== 'phone') return;
  el.innerHTML = compassDial();
  document.getElementById('live-dir').textContent = compassDirection();
  document.getElementById('compass-status').textContent = compassStatus();
}

function onHeading({ heading, accuracy, trueNorth }) {
  const C = state.live.compass;
  // Smooth on the circle (sin/cos) so 359° → 1° doesn't swing through 180°.
  const r = (heading * Math.PI) / 180;
  const k = C.heading === null ? 1 : 0.3;
  C.sx = (1 - k) * C.sx + k * Math.cos(r);
  C.sy = (1 - k) * C.sy + k * Math.sin(r);
  C.heading = norm360((Math.atan2(C.sy, C.sx) * 180) / Math.PI);
  C.accuracy = accuracy;
  C.trueNorth = trueNorth;
  C.frame ||= requestAnimationFrame(() => {
    C.frame = 0;
    paintCompass();
  });
}

async function setCompassMode(mode) {
  const C = state.live.compass;
  if (mode === C.mode) return;
  if (mode !== 'phone') {
    stopCompass();
    return render();
  }
  Object.assign(C, { mode: 'phone', heading: null, message: '' });
  const pending = () => {};
  C.stop = pending;
  render();
  const stop = await compass.start(state.live.here, onHeading, (reason) => {
    C.message =
      reason === 'denied'
        ? 'Motion & orientation access is off. Allow it in your phone’s settings, then try again.'
        : 'This phone’s compass isn’t available.';
    paintCompass();
  });
  // Switched back (or left the tab) while starting: don't leave the sensor running.
  if (C.stop === pending) C.stop = stop;
  else stop();
}

function stopCompass() {
  const C = state.live.compass;
  C.stop?.();
  Object.assign(C, { mode: 'nose', stop: null, heading: null });
}

function settingsView() {
  const s = state.settings;
  const opts = (obj, cur) => Object.entries(obj).map(([k, v]) => `<option value="${k}" ${k === cur ? 'selected' : ''}>${esc(v.name)}</option>`).join('');
  const alts = [31000, 33000, 35000, 36000, 37000, 39000, 41000];
  const curFt = Math.round(s.cruiseM / FT / 1000) * 1000;
  return `
  <section class="panel">
    <h2>Calculation</h2>
    <label class="field" for="s-method"><span>Method (Fajr and Isha angles)</span><select id="s-method" data-setting="method">${opts(METHODS, s.method)}</select></label>
    <label class="field" for="s-asr"><span>Asr</span><select id="s-asr" data-setting="asr">${opts(ASR, s.asr)}</select></label>
    <label class="field" for="s-hl"><span>When twilight never ends (high latitudes)</span><select id="s-hl" data-setting="highLatitude">${opts(HIGH_LATITUDE, s.highLatitude)}</select></label>
    <label class="toggle" for="s-vis"><span>Sunrise and sunset as seen from the aircraft<small>At cruising height the horizon is about 3° lower, so the sun sets 10–20 minutes later than on the ground below.</small></span><input id="s-vis" type="checkbox" data-setting="visibleHorizon" ${s.visibleHorizon ? 'checked' : ''}></label>
    <label class="field" for="s-alt"><span>Cruising altitude</span><select id="s-alt" data-setting="cruiseM">${alts.map((ft) => `<option value="${Math.round(ft * FT)}" ${ft === curFt ? 'selected' : ''}>${ft.toLocaleString()} ft</option>`).join('')}</select></label>
  </section>
  <section class="panel">
    <h2>How it works</h2>
    <div class="prose">
      <p>The aircraft is followed minute by minute along the great-circle route. At each moment the sun’s position is computed for the point the aircraft is over, and a prayer time is the moment the sun crosses its threshold: <strong>Fajr</strong> and <strong>Isha</strong> at the method’s twilight angle, <strong>Dhuhr</strong> at the sun’s highest point, <strong>Asr</strong> by shadow length, <strong>Maghrib</strong> at sunset.</p>
      <p>Flying west stretches the day and flying east shrinks it, so a prayer can come sooner or later than on the ground — or not at all during the flight.</p>
      <p>On polar routes twilight may never end. Then Fajr and Isha are estimated with the rule above, and marked as estimated.</p>
      <p>These are astronomical times. Whether to combine or shorten prayers while travelling, and how to pray in your seat, are questions for a scholar you trust.</p>
    </div>
  </section>`;
}

const TABS = [
  ['flight', 'Flight', '<path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/>'],
  ['live', 'Live', '<circle cx="12" cy="12" r="9"/><path d="M12 7l2.5 7L12 12.5 9.5 14z"/>'],
  ['settings', 'Settings', '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>'],
];

function render() {
  if (state.tab !== 'live' && state.live.compass.stop) stopCompass(); // save battery
  $tabs.innerHTML = TABS.map(
    ([id, label, icon]) => `<button type="button" role="tab" id="tab-${id}" aria-selected="${state.tab === id}" data-tab="${id}"><svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>${label}</button>`,
  ).join('');
  if (state.tab === 'flight') {
    $app.innerHTML = masthead() + flightForm();
    renderResults();
  } else if (state.tab === 'live') {
    $app.innerHTML = masthead() + liveView();
  } else {
    $app.innerHTML = masthead() + settingsView();
  }
}

// ——— interaction ———
/** `changes` maps "<leg>.<field>" keys to values. */
function saveForm(changes) {
  for (const [key, value] of Object.entries(changes)) {
    const [i, name] = key.split('.');
    state.form.legs[+i][name] = value;
    // A connecting flight leaves from here: keep its heading up to date.
    const via = document.getElementById(`via-${+i + 1}`);
    if (name === 'to' && via) via.textContent = viaText(+i + 1);
  }
  state.form.example = false;
  store.set('form', state.form);
  recompute();
  renderResults();
}

function setMode(i, mode) {
  const f = state.form.legs[i];
  if (mode === f.mode) return;
  // Carry the current flight over so switching doesn't lose it.
  const leg = state.plan?.legs[i];
  if (leg) {
    const arr = utcToZoned(leg.arrive, leg.to.tz);
    const mins = Math.round((leg.arrive - leg.depart) / MIN);
    Object.assign(f, { arrDate: arr.date, arrTime: arr.time, durH: Math.floor(mins / 60), durM: mins % 60 });
  }
  f.mode = mode;
  store.set('form', state.form);
  render();
}

/** A new connecting flight, leaving two hours after the last one lands (if that's known). */
function addLeg() {
  const legs = state.form.legs;
  if (legs.length >= MAX_LEGS) return;
  const last = state.plan?.legs.length === legs.length ? state.plan.legs[legs.length - 1] : null;
  const leg = { ...LEG_FIELDS };
  if (last) Object.assign(leg, utcToZoned(last.arrive + 2 * HOUR, last.to.tz));
  legs.push(leg);
  state.form.example = false;
  store.set('form', state.form);
  recompute();
  render();
  document.getElementById(`f-${legs.length - 1}.to`)?.focus();
}

function removeLeg(i) {
  state.form.legs.splice(i, 1);
  store.set('form', state.form);
  recompute();
  render();
}

function showSuggestions(input) {
  const key = input.dataset.key;
  const list = document.getElementById(`s-${key}`);
  const matches = search(input.value);
  const exact = byCode(input.value);
  if (!matches.length || (exact && matches.length === 1)) {
    list.hidden = true;
    return;
  }
  list.innerHTML = matches
    .map((a) => `<li><button type="button" data-pick="${a.iata}" data-for="${key}"><b>${a.iata}</b><span>${esc(cityName(a))} · ${esc(a.name)}</span></button></li>`)
    .join('');
  list.hidden = false;
}

function pickAirport(key, code) {
  const input = document.getElementById(`f-${key}`);
  const a = byCode(code);
  if (input) input.value = code;
  document.getElementById(`s-${key}`).hidden = true;
  document.getElementById(`h-${key}`).textContent = a ? `${cityName(a)} · ${a.name}` : 'Code or city';
  saveForm({ [key]: code });
}

$app.addEventListener('input', (ev) => {
  const t = ev.target;
  if (t.dataset.airport !== undefined) {
    showSuggestions(t);
    const a = byCode(t.value);
    if (a) {
      // A typed code counts straight away; keep the text so a city name can still be typed.
      document.getElementById(`h-${t.dataset.key}`).textContent = `${cityName(a)} · ${a.name}`;
      saveForm({ [t.dataset.key]: a.iata });
    }
    return;
  }
  if (t.dataset.key) saveForm({ [t.dataset.key]: t.value });
});

$app.addEventListener('change', (ev) => {
  const t = ev.target;
  const key = t.dataset.setting;
  if (!key) return;
  const value = t.type === 'checkbox' ? t.checked : key === 'cruiseM' ? +t.value : t.value;
  state.settings = { ...state.settings, [key]: value };
  store.set('settings', state.settings);
  recompute();
});

$app.addEventListener('keydown', (ev) => {
  const t = ev.target;
  if (ev.key === 'Enter' && t.dataset.airport !== undefined) {
    const first = search(t.value)[0];
    if (first) pickAirport(t.dataset.key, first.iata);
    ev.preventDefault();
  }
});

$app.addEventListener('focusout', (ev) => {
  const t = ev.target;
  if (t.dataset?.airport === undefined) return;
  // Let a tap on a suggestion land before hiding the list.
  setTimeout(() => {
    const list = document.getElementById(`s-${t.dataset.key}`);
    if (list && !list.contains(document.activeElement)) list.hidden = true;
  }, 150);
});

$app.addEventListener('click', (ev) => {
  const btn = ev.target.closest('button');
  if (!btn) return;
  if (btn.dataset.pick) return pickAirport(btn.dataset.for, btn.dataset.pick);
  const action = btn.dataset.action;
  if (action === 'swap') {
    const { from, to } = state.form.legs[0];
    saveForm({ '0.from': to, '0.to': from });
    return render();
  }
  if (action === 'mode') return setMode(+btn.dataset.leg, btn.dataset.mode);
  if (action === 'add-leg') return addLeg();
  if (action === 'remove-leg') return removeLeg(+btn.dataset.leg);
  if (action === 'gps-start') return startGps();
  if (action === 'gps-stop') return stopGps();
  if (action === 'compass') return setCompassMode(btn.dataset.mode);
  if (action === 'remind') return setReminders();
  if (action === 'remind-cancel') return cancelReminders();
});

$tabs.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-tab]');
  if (!btn) return;
  state.tab = btn.dataset.tab;
  render();
  window.scrollTo(0, 0);
});

// ——— GPS ———
async function startGps() {
  const L = state.live;
  L.message = 'Waiting for a GPS fix…';
  const pending = () => {}; // shows "Stop" straight away while permission is asked
  L.stop = pending;
  render();
  const stop = await watchPosition(
    (fix) => {
      L.fix = fix;
      L.fixAt = Date.now();
      L.message = '';
      if (state.tab === 'live') render();
    },
    (reason) => {
      L.message =
        reason === 'denied'
          ? 'Location permission is off. Allow it for Salah Aloft in your phone’s settings, then try again.'
          : 'No GPS fix yet. Move closer to a window and keep this screen open.';
      if (reason === 'denied') stopGps(false);
      if (state.tab === 'live') render();
    },
  );
  // Stopped (or denied) while starting up: don't leave the watch running.
  if (L.stop === pending) L.stop = stop;
  else stop();
}

function stopGps(rerender = true) {
  const L = state.live;
  L.stop?.();
  L.stop = null;
  L.fix = null;
  L.result = null;
  if (rerender) render();
}

// Keep Live's countdown moving.
setInterval(() => {
  if (state.tab === 'live' && document.visibilityState === 'visible') render();
}, 20000);

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => state.tab === 'flight' && renderResults(), 150);
});

// ——— updates ———
/**
 * The service worker starts the saved copy of the app at once and fetches a new
 * version in the background. When the new version takes over, reload so it shows
 * now rather than at the next launch. The form is saved on every change, so a
 * reload loses nothing, but wait while GPS is on (it would need a tap to restart)
 * until the app goes to the background.
 */
function registerServiceWorker() {
  const sw = navigator.serviceWorker;
  const updating = !!sw.controller; // no controller = first install: nothing to replace
  let pending = false;
  const reload = () => {
    if (state.live.stop) {
      pending = true;
      return;
    }
    location.reload();
  };
  sw.addEventListener('controllerchange', () => updating && reload());
  sw.register('sw.js')
    .then((reg) => {
      // A Home Screen app is often resumed rather than relaunched: check again when it comes back.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reg.update().catch(() => {});
        else if (pending) location.reload();
      });
    })
    .catch(() => {});
}

// ——— boot ———
(async () => {
  await loadAirports();
  recompute();
  render();
  if (!isNative && 'serviceWorker' in navigator && /^https?:$/.test(location.protocol) && !globalThis.__AIRPORTS__) {
    registerServiceWorker();
  }
})();
