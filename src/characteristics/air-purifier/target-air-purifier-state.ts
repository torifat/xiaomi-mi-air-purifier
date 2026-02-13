import { Service, Characteristic } from 'homebridge';
import type { DeviceProvider } from '../../device-connection';
import { MODE } from '../../miio-consts';

// miio libraries sometimes return a string, sometimes an object like { value: 'auto' }.
function normalizeMode(raw: any): string | undefined {
  if (typeof raw === 'string') {
    return raw;
  }
  if (raw && typeof raw.value === 'string') {
    return raw.value;
  }
  return undefined;
}

// https://developers.homebridge.io/#/characteristic/TargetAirPurifierState
export function add(
  device: DeviceProvider,
  service: Service,
  characteristic: typeof Characteristic.TargetAirPurifierState,
) {
  const { AUTO, MANUAL } = characteristic;

  // Cached value for fast HomeKit reads.
  let cachedValue: number = AUTO;
  let refreshInFlight: Promise<void> | null = null;
  let nextRefreshAfter = 0;

  const refresh = () => {
    const now = Date.now();
    if (refreshInFlight || now < nextRefreshAfter) {
      return;
    }
    refreshInFlight = device
      .run(
        'get mode',
        async (dev) => normalizeMode(await dev.mode()),
        { logFailure: false },
      )
      .then((mode) => {
        const next = mode === MODE.AUTO ? AUTO : MANUAL;
        cachedValue = next;
        service.updateCharacteristic(characteristic, next);
      })
      .catch(() => {
        // ignore - keep cached value
      })
      .finally(() => {
        refreshInFlight = null;
        nextRefreshAfter = Date.now() + 10_000;
      });
  };

  // Re-attach event listeners after every reconnect.
  device.onConnected((dev) => {
    // Try to refresh once after connect (non-blocking).
    refresh();
    if (dev && typeof dev.on === 'function') {
      dev.on('modeChanged', (rawMode: any) => {
        const mode = normalizeMode(rawMode);
        const next = mode === MODE.AUTO ? AUTO : MANUAL;
        cachedValue = next;
        service.updateCharacteristic(characteristic, next);
      });
    }
  });

  return service
    .getCharacteristic(characteristic)
    .onGet(async () => {
      refresh();
      return cachedValue;
    })
    .onSet(async (mode) => {
      // HomeKit only distinguishes AUTO vs MANUAL.
      // On Xiaomi purifiers, "favorite" is the safest/manual mode for setting a custom speed.
      const desiredMode = mode === AUTO ? MODE.AUTO : MODE.FAVORITE;

      const currentMode = await device.run('get mode', async (dev) => normalizeMode(await dev.mode()));

      if (currentMode !== desiredMode) {
        await device.run('set mode', async (dev) => {
          if (typeof dev.changeMode === 'function') {
            return dev.changeMode(desiredMode);
          }
          if (typeof dev.setMode === 'function') {
            return dev.setMode(desiredMode);
          }
          throw new Error('Device does not support mode change');
        });
      }

      // Update cached HomeKit value optimistically.
      cachedValue = mode === AUTO ? AUTO : MANUAL;
      service.updateCharacteristic(characteristic, cachedValue);
    });
}
