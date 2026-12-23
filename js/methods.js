// Calculation conventions. Angles are degrees of the sun below the horizon.
// `ishaMinutes` means Isha is a fixed interval after Maghrib instead of an angle.
// `maghribAngle` (Shia methods) delays Maghrib until the sun is that far below.

export const METHODS = {
  MWL: { name: 'Muslim World League', fajr: 18, isha: 17 },
  ISNA: { name: 'ISNA (North America)', fajr: 15, isha: 15 },
  Egypt: { name: 'Egyptian General Authority', fajr: 19.5, isha: 17.5 },
  UmmAlQura: { name: 'Umm al-Qura (Makkah)', fajr: 18.5, ishaMinutes: 90 },
  Karachi: { name: 'University of Islamic Sciences, Karachi', fajr: 18, isha: 18 },
  Turkey: { name: 'Diyanet (Turkey)', fajr: 18, isha: 17 },
  Dubai: { name: 'Dubai', fajr: 18.2, isha: 18.2 },
  Qatar: { name: 'Qatar', fajr: 18, ishaMinutes: 90 },
  Kuwait: { name: 'Kuwait', fajr: 18, isha: 17.5 },
  Singapore: { name: 'MUIS / JAKIM / Kemenag (SE Asia)', fajr: 20, isha: 18 },
  France: { name: 'UOIF (France)', fajr: 12, isha: 12 },
  Tehran: { name: 'Institute of Geophysics, Tehran', fajr: 17.7, isha: 14, maghribAngle: 4.5 },
  Jafari: { name: 'Shia Ithna Ashari (Qum)', fajr: 16, isha: 14, maghribAngle: 4 },
};

export const ASR = {
  standard: { name: 'Standard (Shafiʿi, Maliki, Hanbali)', factor: 1 },
  hanafi: { name: 'Hanafi', factor: 2 },
};

// Used where Fajr/Isha never happen (sun never gets deep enough below the
// horizon) or would fall later/earlier than this share of the night allows.
export const HIGH_LATITUDE = {
  middle: { name: 'Middle of the night', portion: () => 1 / 2 },
  seventh: { name: 'One-seventh of the night', portion: () => 1 / 7 },
  angle: { name: 'Twilight angle (angle ÷ 60 of the night)', portion: (angle) => angle / 60 },
};

export const PRAYERS = {
  fajr: { en: 'Fajr', ar: 'الفجر' },
  sunrise: { en: 'Sunrise', ar: 'الشروق', note: 'Fajr time ends' },
  dhuhr: { en: 'Dhuhr', ar: 'الظهر' },
  asr: { en: 'Asr', ar: 'العصر' },
  maghrib: { en: 'Maghrib', ar: 'المغرب' },
  isha: { en: 'Isha', ar: 'العشاء' },
};

export const DEFAULT_SETTINGS = {
  method: 'MWL',
  asr: 'standard',
  highLatitude: 'angle',
  visibleHorizon: true,
  cruiseM: 11000,
};
