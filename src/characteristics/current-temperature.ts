import { Service, Characteristic } from 'homebridge';
import type { DeviceProvider } from '../device-connection';

// https://developers.homebridge.io/#/characteristic/CurrentTemperature
export function add(
  device: DeviceProvider,
  service: Service,
  characteristic: typeof Characteristic.CurrentTemperature,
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
        'get temperature',
        async (dev) => {
          const t = await dev.temperature();
          // Temperature can be { value: 23.4, unit: 'C' }
          cachedValue = Number(t?.value ?? t) || 0;
          service.updateCharacteristic(characteristic, cachedValue);
        },
        { logFailure: false },
      )
      .catch(() => {
        // ignore
      })
      .finally(() => {
        refreshInFlight = null;
        nextRefreshAfterMs = Date.now() + 10_000;
      });
  };

  // Re-attach event listeners after every reconnect.
  device.onConnected((dev) => {
    if (dev && typeof dev.on === 'function') {
      dev.on('temperatureChanged', ({ value }: any) => {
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
