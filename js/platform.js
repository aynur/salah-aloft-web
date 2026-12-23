// Device services for the web / PWA build. The native app build swaps this
// module for platform.native.js (see tools/build-native.mjs); both export
// the same interface.

export const isNative = false;

const toFix = (c) => ({
  lat: c.latitude,
  lon: c.longitude,
  altitudeM: c.altitude ?? undefined,
  heading: Number.isFinite(c.heading) && c.speed > 20 ? c.heading : undefined,
  speed: c.speed ?? undefined,
  accuracy: c.accuracy,
});

/**
 * Follow the device position. onFix gets {lat, lon, altitudeM, heading, speed, accuracy};
 * onError gets 'denied' | 'unavailable'. Returns a function that stops watching.
 */
export async function watchPosition(onFix, onError) {
  if (!('geolocation' in navigator)) {
    onError('unavailable');
    return () => {};
  }
  const id = navigator.geolocation.watchPosition(
    (pos) => onFix(toFix(pos.coords)),
    (err) => onError(err.code === err.PERMISSION_DENIED ? 'denied' : 'unavailable'),
    { enableHighAccuracy: true, maximumAge: 30000, timeout: 120000 },
  );
  return () => navigator.geolocation.clearWatch(id);
}

// Scheduled notifications need the native app; browsers can't fire them reliably offline.
export const reminders = null;

/**
 * Phone heading from the browser's orientation events (iOS Safari: webkitCompassHeading
 * after a permission prompt; Android Chrome: deviceorientationabsolute).
 * onHeading gets {heading, trueNorth, accuracy}; onError gets 'denied' | 'unavailable'.
 */
export const compass =
  typeof window !== 'undefined' && 'DeviceOrientationEvent' in window
    ? {
        async start(_position, onHeading, onError) {
          const DOE = window.DeviceOrientationEvent;
          if (typeof DOE.requestPermission === 'function') {
            try {
              if ((await DOE.requestPermission()) !== 'granted') {
                onError('denied');
                return () => {};
              }
            } catch {
              onError('denied');
              return () => {};
            }
          }
          const absolute = 'ondeviceorientationabsolute' in window;
          const type = absolute ? 'deviceorientationabsolute' : 'deviceorientation';
          let received = false;
          const handler = (e) => {
            let heading;
            let accuracy = -1;
            if (Number.isFinite(e.webkitCompassHeading)) {
              heading = e.webkitCompassHeading;
              accuracy = e.webkitCompassAccuracy ?? -1;
            } else if ((absolute || e.absolute) && Number.isFinite(e.alpha)) {
              heading = (360 - e.alpha) % 360;
            } else return;
            received = true;
            onHeading({ heading, trueNorth: false, accuracy });
          };
          window.addEventListener(type, handler);
          const timer = setTimeout(() => received || onError('unavailable'), 4000);
          return () => {
            clearTimeout(timer);
            window.removeEventListener(type, handler);
          };
        },
      }
    : null;
