import { Service, Characteristic } from 'homebridge';
import type { DeviceProvider } from '../../device-connection';

// https://developers.homebridge.io/#/characteristic/FilterLifeLevel
export function add(
  device: DeviceProvider,
  service: Service,
  characteristic: typeof Characteristic.FilterLifeLevel,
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
        'get filter life level',
        async (dev) => {
          if (typeof dev.filterLifeLevel !== 'function') {
            // Some models don't expose this (avoid crashing the accessory).
            return 0;
          }
          const v = await dev.filterLifeLevel();
          return Number(v) || 0;
        },
        { logFailure: false },
      )
      .then((v) => {
        cachedValue = v;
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
      dev.on('filterLifeChanged', (value: number) => {
        cachedValue = Number(value) || 0;
        service.updateCharacteristic(characteristic, cachedValue);
      });
    }
    scheduleRefresh();
  });

  return service.getCharacteristic(characteristic).onGet(async () => {
    scheduleRefresh();
    return cachedValue;
  });
}
