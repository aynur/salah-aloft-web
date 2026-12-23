// Solar position from the low-precision formulas in Jean Meeus,
// "Astronomical Algorithms" (ch. 25 and 12). Accurate to ~0.01°, which is
// a few seconds of time — far below the uncertainty of a flight path.

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;

export const norm360 = (x) => ((x % 360) + 360) % 360;
export const norm180 = (x) => {
  const y = norm360(x);
  return y > 180 ? y - 360 : y;
};

/** Days since J2000.0 for a Unix time in milliseconds. */
const daysSinceJ2000 = (ms) => ms / 86400000 + 2440587.5 - 2451545.0;

/** Sun's right ascension and declination (degrees) and Greenwich sidereal time. */
export function sunCoords(ms) {
  const d = daysSinceJ2000(ms);
  const T = d / 36525;
  const L0 = norm360(280.46646 + 36000.76983 * T + 0.0003032 * T * T);
  const M = (357.52911 + 35999.05029 * T - 0.0001537 * T * T) * RAD;
  const C =
    (1.914602 - 0.004817 * T - 0.000014 * T * T) * Math.sin(M) +
    (0.019993 - 0.000101 * T) * Math.sin(2 * M) +
    0.000289 * Math.sin(3 * M);
  const omega = (125.04 - 1934.136 * T) * RAD;
  const lambda = (L0 + C - 0.00569 - 0.00478 * Math.sin(omega)) * RAD;
  const eps0 = 23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60;
  const eps = (eps0 + 0.00256 * Math.cos(omega)) * RAD;

  const ra = norm360(Math.atan2(Math.cos(eps) * Math.sin(lambda), Math.cos(lambda)) * DEG);
  const decl = Math.asin(Math.sin(eps) * Math.sin(lambda)) * DEG;
  const gmst = norm360(280.46061837 + 360.98564736629 * d + 0.000387933 * T * T - (T * T * T) / 38710000);
  return { ra, decl, gmst };
}

/**
 * Sun as seen from (lat, lon) at time ms.
 * altitude: geometric altitude above the astronomical horizon, degrees.
 * hourAngle: degrees in (-180, 180]; negative before local solar noon.
 */
export function sunAt(ms, lat, lon) {
  const { ra, decl, gmst } = sunCoords(ms);
  const hourAngle = norm180(gmst + lon - ra);
  const phi = lat * RAD;
  const dl = decl * RAD;
  const altitude =
    Math.asin(Math.sin(phi) * Math.sin(dl) + Math.cos(phi) * Math.cos(dl) * Math.cos(hourAngle * RAD)) * DEG;
  return { altitude, hourAngle, decl };
}

/**
 * Sun altitude at which Asr begins: an object's shadow equals `shadowFactor`
 * times its height plus its shadow at solar noon (1 = majority, 2 = Hanafi).
 */
export function asrAltitude(lat, decl, shadowFactor) {
  const noonShadow = Math.tan(Math.abs(lat - decl) * RAD);
  return Math.atan(1 / (shadowFactor + noonShadow)) * DEG;
}

/**
 * Apparent dip of the horizon, in degrees, for an observer `meters` above
 * the surface, including standard atmospheric refraction (≈1.76′·√h).
 */
export function horizonDip(meters) {
  return meters > 0 ? (1.76 * Math.sqrt(meters)) / 60 : 0;
}
