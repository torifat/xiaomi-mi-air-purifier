import { Service, Characteristic } from 'homebridge';
import type { DeviceProvider } from '../device-connection';

function pm2_5ToAqi(aqi: number) {
  if (!aqi) {
    return 0; // Error or unknown response
  } else if (aqi <= 25) {
    return 1; // Return EXCELLENT
  } else if (aqi > 25 && aqi <= 50) {
    return 2; // Return GOOD
  } else if (aqi > 50 && aqi <= 75) {
    return 3; // Return FAIR
  } else if (aqi > 75 && aqi <= 100) {
    return 4; // Return INFERIOR
  } else if (aqi > 100) {
    return 5; // Return POOR (Homekit only goes to cat 5, so the last two AQI cats of Very Unhealty and Hazardous.
  } else {
    return 0; // Error or unknown response.
  }
}

// https://developers.homebridge.io/#/characteristic/AirQuality
export function add(
  device: DeviceProvider,
  service: Service,
  characteristic: typeof Characteristic.AirQuality,
) {
  // Cached value for fast HomeKit reads.
  let cachedValue = 0;
  let refreshInFlight: Promise<void> | null = null;
  let nextRefreshAfterMs = 0;

  const scheduleRefresh = () => {
    const now = Date.now();
    if (refreshInFlight || now < nextRefreshAfterMs) {
      return;
    }
    refreshInFlight = device
      .run(
        'get pm2.5',
        async (dev) => {
          if (typeof dev.pm2_5 !== 'function') {
            return 0;
          }
          return Number(await dev.pm2_5()) || 0;
        },
        { logFailure: false },
      )
      .then((pm) => {
        cachedValue = pm2_5ToAqi(pm);
        service.updateCharacteristic(characteristic, cachedValue);
      })
      .catch(() => {
        /* cache stays */
      })
      .finally(() => {
        refreshInFlight = null;
        nextRefreshAfterMs = Date.now() + 10_000;
      });
  };

  // Re-attach event listeners after every reconnect.
  device.onConnected((dev) => {
    if (dev && typeof dev.on === 'function') {
      dev.on('pm2.5Changed', (value: number) => {
        cachedValue = pm2_5ToAqi(value);
        service.updateCharacteristic(characteristic, cachedValue);
      });
    }
  });

  return service.getCharacteristic(characteristic).onGet(async () => {
    scheduleRefresh();
    return cachedValue;
  });
}
