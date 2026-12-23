// Great-circle geometry and the aircraft's position over time.

import { norm180, norm360 } from './solar.js';

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;
export const EARTH_RADIUS_KM = 6371.0088;
export const KAABA = { lat: 21.422487, lon: 39.826206 };

const toVec = ({ lat, lon }) => [
  Math.cos(lat * RAD) * Math.cos(lon * RAD),
  Math.cos(lat * RAD) * Math.sin(lon * RAD),
  Math.sin(lat * RAD),
];
const fromVec = ([x, y, z]) => ({
  lat: Math.atan2(z, Math.hypot(x, y)) * DEG,
  lon: Math.atan2(y, x) * DEG,
});

/** Central angle between two points, radians. */
export function centralAngle(a, b) {
  const dLat = (b.lat - a.lat) * RAD;
  const dLon = (b.lon - a.lon) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export const distanceKm = (a, b) => centralAngle(a, b) * EARTH_RADIUS_KM;

/** Initial great-circle course from a to b, degrees clockwise from true north. */
export function bearing(a, b) {
  const p1 = a.lat * RAD;
  const p2 = b.lat * RAD;
  const dl = (b.lon - a.lon) * RAD;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return norm360(Math.atan2(y, x) * DEG);
}

/** Point a fraction f of the way along the great circle from a to b. */
export function interpolate(a, b, f) {
  const d = centralAngle(a, b);
  if (d < 1e-9) return { lat: a.lat, lon: a.lon };
  const va = toVec(a);
  const vb = toVec(b);
  const wa = Math.sin((1 - f) * d) / Math.sin(d);
  const wb = Math.sin(f * d) / Math.sin(d);
  return fromVec(va.map((c, i) => wa * c + wb * vb[i]));
}

export const qiblaBearing = (p) => bearing(p, KAABA);

/**
 * A flight from `from` to `to` ({lat, lon}) between Unix ms `depart` and
 * `arrive`, following the great circle at constant ground speed. Altitude
 * climbs to `cruiseM` over `climbMin` minutes and descends over `descentMin`.
 * Before departure the aircraft is on the ground at `from`, after arrival at `to`.
 * For a track that starts mid-air (live mode) pass `startAltitudeM` and `climbMin: 0`.
 */
export function makeFlight({ from, to, depart, arrive, cruiseM = 11000, climbMin = 20, descentMin = 30, startAltitudeM = 0 }) {
  const span = arrive - depart;
  const climb = Math.min(climbMin * 60000, span / 3);
  const descent = Math.min(descentMin * 60000, span / 3);
  const course = (p, f) => {
    // Bearing along the route from the current point; at the very end use the
    // bearing we arrived on (reverse of the final course from `to`).
    if (f < 0.999) return bearing(p, to);
    return norm360(bearing(to, from) + 180);
  };
  return {
    from,
    to,
    depart,
    arrive,
    cruiseM,
    distanceKm: distanceKm(from, to),
    at(ms) {
      if (ms <= depart) return { lat: from.lat, lon: from.lon, altitudeM: startAltitudeM, heading: bearing(from, to), phase: startAltitudeM ? 'air' : 'ground' };
      if (ms >= arrive) return { lat: to.lat, lon: to.lon, altitudeM: 0, heading: course(to, 1), phase: 'ground' };
      const f = (ms - depart) / span;
      const p = interpolate(from, to, f);
      let altitudeM = cruiseM;
      if (ms - depart < climb) {
        // Jets climb fastest right after take-off and level off gradually.
        const c = (ms - depart) / climb;
        altitudeM = startAltitudeM + (cruiseM - startAltitudeM) * (1 - (1 - c) ** 2);
      } else if (arrive - ms < descent) altitudeM = (cruiseM * (arrive - ms)) / descent;
      return { ...p, altitudeM, heading: course(p, f), phase: 'air' };
    },
  };
}

/**
 * A journey of one or more flights, built from makeFlight tracks in time order.
 * Between two flights the aircraft (well, the passenger) is on the ground at the
 * connecting airport. `at(ms)` also says which part of the journey it is in:
 * `leg` is the index of the flight in the air, or `layover` the index of the
 * connection (between leg i and i+1).
 */
export function makeJourney(flights) {
  const legs = flights;
  const first = legs[0];
  const last = legs[legs.length - 1];
  return {
    legs,
    from: first.from,
    to: last.to,
    depart: first.depart,
    arrive: last.arrive,
    cruiseM: first.cruiseM,
    distanceKm: legs.reduce((sum, l) => sum + l.distanceKm, 0),
    airMs: legs.reduce((sum, l) => sum + (l.arrive - l.depart), 0),
    at(ms) {
      if (ms <= first.depart) return { ...first.at(ms), leg: 0 };
      for (let i = 0; i < legs.length; i++) {
        const l = legs[i];
        if (ms < l.arrive) return { ...l.at(ms), leg: i };
        const next = legs[i + 1];
        if (next && ms < next.depart) {
          // Waiting at the connection: on the ground, facing the next flight's course.
          return { lat: l.to.lat, lon: l.to.lon, altitudeM: 0, heading: bearing(l.to, next.to), phase: 'ground', layover: i };
        }
      }
      return { ...last.at(ms), leg: legs.length - 1 };
    },
  };
}

/** Signed angle from the aircraft's nose to the Qibla: negative = left, positive = right. */
export const qiblaRelative = (p) => norm180(qiblaBearing(p) - p.heading);
