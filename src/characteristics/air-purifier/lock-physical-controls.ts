import { Service, Characteristic } from 'homebridge';
import type { DeviceProvider } from '../../device-connection';

// https://developers.homebridge.io/#/characteristic/LockPhysicalControls
export function add(
  device: DeviceProvider,
  service: Service,
  characteristic: typeof Characteristic.LockPhysicalControls,
) {
  const { CONTROL_LOCK_ENABLED, CONTROL_LOCK_DISABLED } = characteristic;

  // Cached value for fast HomeKit reads.
  let cachedValue: number = CONTROL_LOCK_DISABLED;
  let refreshInFlight: Promise<void> | null = null;
  let nextRefreshAfterMs = 0;

  const scheduleRefresh = () => {
    const now = Date.now();
    if (refreshInFlight || now < nextRefreshAfterMs) {
      return;
    }
    refreshInFlight = device
      .run(
        'get child lock',
        async (dev) => {
          if (typeof dev.childLock !== 'function') {
            // Some models don't support this capability.
            return false;
          }
          const raw = await dev.childLock();
          return typeof raw === 'boolean' ? raw : !!(raw?.value ?? raw);
        },
        { logFailure: false },
      )
      .then((isLocked) => {
        cachedValue = isLocked ? CONTROL_LOCK_ENABLED : CONTROL_LOCK_DISABLED;
        service.updateCharacteristic(characteristic, cachedValue);
      })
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
      dev.on('childLockChanged', (isLocked: boolean) => {
        cachedValue = isLocked ? CONTROL_LOCK_ENABLED : CONTROL_LOCK_DISABLED;
        service.updateCharacteristic(characteristic, cachedValue);
      });
    }
    scheduleRefresh();
  });

  return service
    .getCharacteristic(characteristic)
    .onGet(async () => {
      scheduleRefresh();
      return cachedValue;
    })
    .onSet(async (newStatus) => {
      const desired = newStatus === CONTROL_LOCK_ENABLED;

      await device.run('set child lock', async (dev) => {
        if (typeof dev.changeChildLock === 'function') {
          return dev.changeChildLock(desired);
        }
        if (typeof dev.setChildLock === 'function') {
          return dev.setChildLock(desired);
        }
        throw new Error('Device does not support child lock control');
      });

      cachedValue = desired ? CONTROL_LOCK_ENABLED : CONTROL_LOCK_DISABLED;
      service.updateCharacteristic(characteristic, cachedValue);
    });
}
