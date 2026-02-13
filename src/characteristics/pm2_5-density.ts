import { Service, Characteristic } from 'homebridge';
import type { DeviceProvider } from '../device-connection';

// https://developers.homebridge.io/#/characteristic/PM2_5Density
export function add(
  device: DeviceProvider,
  service: Service,
  characteristic: typeof Characteristic.PM2_5Density,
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
      .then((v) => {
        cachedValue = Number(v) || 0;
        service.updateCharacteristic(characteristic, cachedValue);
      })
      .catch(() => undefined)
      .finally(() => {
        refreshInFlight = null;
        nextRefreshAfterMs = Date.now() + 10_000;
      });
  };

  // Re-attach event listeners after every reconnect.
  device.onConnected((dev) => {
    if (dev && typeof dev.on === 'function') {
      dev.on('pm2.5Changed', (value: number) => {
        cachedValue = Number(value) || 0;
        service.updateCharacteristic(characteristic, cachedValue);
      });
    }
  });

  return service.getCharacteristic(characteristic).onGet(async () => {
    scheduleRefresh();
    return cachedValue;
  });
}
