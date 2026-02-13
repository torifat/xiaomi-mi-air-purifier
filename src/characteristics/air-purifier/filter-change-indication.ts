import { Service, Characteristic } from 'homebridge';
import type { DeviceProvider } from '../../device-connection';

export const DEFAULT_FILTER_CHANGE_THRESHOLD = 5;

interface FilterChangeIndicationOptions {
  filterChangeThreshold: number;
}

// https://developers.homebridge.io/#/characteristic/FilterChangeIndication
export function add(
  device: DeviceProvider,
  service: Service,
  characteristic: typeof Characteristic.FilterChangeIndication,
  options: FilterChangeIndicationOptions,
) {
  const { FILTER_OK, CHANGE_FILTER } = characteristic;

  // Cached value for fast HomeKit reads.
  let cachedValue: number = FILTER_OK;
  let refreshInFlight: Promise<void> | null = null;
  let nextRefreshAfterMs = 0;

  const compute = (level: number) => (level <= options.filterChangeThreshold ? CHANGE_FILTER : FILTER_OK);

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
            return 0;
          }
          return Number(await dev.filterLifeLevel()) || 0;
        },
        { logFailure: false },
      )
      .then((level) => {
        cachedValue = compute(level);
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
        cachedValue = compute(value);
        service.updateCharacteristic(characteristic, cachedValue);
      });
    }
  });

  return service.getCharacteristic(characteristic).onGet(async () => {
    scheduleRefresh();
    return cachedValue;
  });
}
