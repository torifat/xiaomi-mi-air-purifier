import { Service, Characteristic } from 'homebridge';
import type { DeviceProvider } from '../device-connection';

// https://developers.homebridge.io/#/characteristic/CurrentRelativeHumidity
export function add(
  device: DeviceProvider,
  service: Service,
  characteristic: typeof Characteristic.CurrentRelativeHumidity,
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
        'get humidity',
        async (dev) => {
          if (typeof dev.rh !== 'function') {
            cachedValue = 0;
            return;
          }
          cachedValue = Number(await dev.rh()) || 0;
          service.updateCharacteristic(characteristic, cachedValue);
        },
        { logFailure: false },
      )
      .catch(() => undefined)
      .finally(() => {
        refreshInFlight = null;
        nextRefreshAfterMs = Date.now() + 10_000;
      });
  };

  // Re-attach event listeners after every reconnect.
  device.onConnected((dev) => {
    if (dev && typeof dev.on === 'function') {
      dev.on('relativeHumidityChanged', (value: number) => {
        cachedValue = Number(value) || 0;
        service.updateCharacteristic(characteristic, cachedValue);
      });
    }
  });

  return service.getCharacteristic(characteristic).onGet(() => {
    scheduleRefresh();
    return cachedValue;
  });
}
