import { Service, Characteristic } from 'homebridge';
import type { DeviceProvider } from '../../device-connection';

// https://developers.homebridge.io/#/characteristic/Active

/**
 * @takenek/miio sometimes returns primitives and sometimes objects like { value: ... }.
 * Normalize to a boolean for HomeKit.
 */
function normalizeBoolean(raw: any): boolean {
  if (typeof raw === 'boolean') {
    return raw;
  }

  // Common miio pattern: { value: 0/1 }
  if (raw && typeof raw === 'object' && 'value' in raw) {
    return Boolean((raw as any).value);
  }

  return Boolean(raw);
}

export function add(
  device: DeviceProvider,
  service: Service,
  characteristic: typeof Characteristic.Active,
) {
  const { ACTIVE, INACTIVE } = characteristic;

  // Cached value used for fast HomeKit reads (prevents "slow read handler" warnings).
  // Updated from:
  //  - miio events (powerChanged)
  //  - background refresh triggered by HomeKit reads
  let lastIsOn = false;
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
        lastIsOn = isOn;
        service.updateCharacteristic(characteristic, isOn ? ACTIVE : INACTIVE);
      })
      .catch(() => {
        // Intentionally quiet for reads; failures are handled by reconnect logic.
      })
      .finally(() => {
        refreshInFlight = null;
        // Throttle refreshes to avoid spamming when HomeKit polls frequently.
        nextRefreshAfter = Date.now() + 10_000;
      });
  };

  // Re-attach event listeners after every reconnect.
  device.onConnected((dev) => {
    if (dev && typeof dev.on === 'function') {
      dev.on('powerChanged', (isOn: boolean) => {
        lastIsOn = Boolean(isOn);
        service.updateCharacteristic(characteristic, isOn ? ACTIVE : INACTIVE);
      });
    }

    // Try to populate cache after (re)connect.
    scheduleRefresh();
  });

  return service
    .getCharacteristic(characteristic)
    .onGet(async () => {
      // Return cached value immediately; refresh in background.
      scheduleRefresh();
      return lastIsOn ? ACTIVE : INACTIVE;
    })
    .onSet(async (newStatus) => {
      const desiredOn = newStatus === ACTIVE;

      const currentOn = await device.run('get power', async (dev) => {
        const raw = await dev.power();
        return normalizeBoolean(raw);
      });

      // Avoid toggling if the device is already in the requested state.
      if (currentOn === desiredOn) {
        return;
      }

      await device.run('set power', async (dev) => {
        // @takenek/miio uses different method names depending on the model.
        // Try the common ones and fall back gracefully.
        if (typeof dev.setPower === 'function') {
          return dev.setPower(desiredOn);
        }
        if (typeof dev.changePower === 'function') {
          return dev.changePower(desiredOn);
        }
        if (typeof dev.togglePower === 'function') {
          // Worst case: toggle (only if we know it's different).
          return dev.togglePower();
        }
        throw new Error('Device does not support power control');
      });

      // Update cache optimistically after a successful write.
      lastIsOn = desiredOn;
      service.updateCharacteristic(characteristic, desiredOn ? ACTIVE : INACTIVE);
    });
}
