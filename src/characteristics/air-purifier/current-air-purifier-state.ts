import { Service, Characteristic } from 'homebridge';
import type { DeviceProvider } from '../../device-connection';

// https://developers.homebridge.io/#/characteristic/CurrentAirPurifierState

function normalizeBoolean(raw: any): boolean {
  if (typeof raw === 'boolean') {
    return raw;
  }

  if (raw && typeof raw === 'object' && 'value' in raw) {
    return Boolean((raw as any).value);
  }

  return Boolean(raw);
}

export function add(
  device: DeviceProvider,
  service: Service,
  characteristic: typeof Characteristic.CurrentAirPurifierState,
) {
  const {
    INACTIVE,
    // IDLE - Shows "Turning off.." with a spinner,
    PURIFYING_AIR,
  } = characteristic;

  // Cached value for fast reads.
  let lastValue: number = INACTIVE;
  let refreshInFlight: Promise<void> | null = null;
  let nextRefreshAfter = 0;

  const scheduleRefresh = () => {
    const now = Date.now();
    if (refreshInFlight || now < nextRefreshAfter) {
      return;
    }

    refreshInFlight = device
      .run(
        'get power',
        async (dev) => {
          const raw = await dev.power();
          return normalizeBoolean(raw);
        },
        { logFailure: false },
      )
      .then((isOn) => {
        lastValue = isOn ? PURIFYING_AIR : INACTIVE;
        service.updateCharacteristic(characteristic, lastValue);
      })
      .catch(() => undefined)
      .finally(() => {
        refreshInFlight = null;
        nextRefreshAfter = Date.now() + 10_000;
      });
  };

  // Re-attach event listeners after every reconnect.
  device.onConnected((dev) => {
    if (dev && typeof dev.on === 'function') {
      dev.on('powerChanged', (isOn: boolean) => {
        lastValue = isOn ? PURIFYING_AIR : INACTIVE;
        service.updateCharacteristic(characteristic, lastValue);
      });
    }
  });

  return service.getCharacteristic(characteristic).onGet(async () => {
    scheduleRefresh();
    return lastValue;
  });
}
