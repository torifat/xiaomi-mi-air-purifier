import { Service, Characteristic } from 'homebridge';
import type { DeviceProvider } from '../../device-connection';
import { MODE } from '../../miio-consts';

// https://developers.homebridge.io/#/characteristic/RotationSpeed

/**
 * Xiaomi miIO typically exposes fan speed as RPM (0..3000) via `fanSpeed()` / `changeFanSpeed(rpm)`.
 * HomeKit `RotationSpeed` is always a percentage (0..100).
 *
 * Original upstream plugin used RPM<->% conversion via `RATIO = 30` (100% = 3000rpm).
 * Without this conversion Homebridge will warn about illegal values (>100), e.g. 389/446.
 */
const RPM_MAX = 3000;
const RATIO = 30; // 100% * 30 = 3000rpm

function normalizeNumber(raw: any): number {
  // Some miio calls return a primitive, some return { value: ... }.
  if (raw && typeof raw === 'object' && 'value' in raw) {
    raw = (raw as any).value;
  }

  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

function normalizeMode(raw: any): string {
  if (raw && typeof raw === 'object' && 'value' in raw) {
    raw = (raw as any).value;
  }
  return String(raw);
}

function clamp01to100(n: number): number {
  return Math.max(0, Math.min(100, n));
}

function clampRpm(n: number): number {
  return Math.max(0, Math.min(RPM_MAX, n));
}

function rpmToPercent(rpm: number): number {
  // Round to integer to avoid noisy updates and to match Home.app slider behavior.
  return clamp01to100(Math.round(rpm / RATIO));
}

function percentToRpm(percent: number): number {
  return clampRpm(Math.round(percent * RATIO));
}

/**
 * Some models expose "favorite level" (usually 0..16) instead of raw RPM.
 * We map it to 0..100 as a best-effort fallback.
 */
const FAVORITE_LEVEL_MAX = 16;

function favoriteLevelToPercent(level: number): number {
  const l = Math.max(0, Math.min(FAVORITE_LEVEL_MAX, Math.round(level)));
  return clamp01to100(Math.round((l / FAVORITE_LEVEL_MAX) * 100));
}

function percentToFavoriteLevel(percent: number): number {
  const p = clamp01to100(percent);
  return Math.max(0, Math.min(FAVORITE_LEVEL_MAX, Math.round((p / 100) * FAVORITE_LEVEL_MAX)));
}

async function getSpeedPercent(dev: any): Promise<number> {
  // Prefer RPM if the device exposes it.
  if (typeof dev.fanSpeed === 'function') {
    const rpm = normalizeNumber(await dev.fanSpeed());
    return rpmToPercent(rpm);
  }

  // Fallback: favorite level (0..16 on most models).
  if (typeof dev.favoriteLevel === 'function') {
    const level = normalizeNumber(await dev.favoriteLevel());
    return favoriteLevelToPercent(level);
  }
  if (typeof dev.getFavoriteLevel === 'function') {
    const level = normalizeNumber(await dev.getFavoriteLevel());
    return favoriteLevelToPercent(level);
  }

  // Last resort: if some miio binding already returns 0..100.
  if (typeof dev.getFanSpeed === 'function') {
    return clamp01to100(normalizeNumber(await dev.getFanSpeed()));
  }

  return 0;
}

async function setSpeedFromPercent(dev: any, percent: number): Promise<void> {
  const p = clamp01to100(percent);

  // Prefer RPM setters when available.
  const rpm = percentToRpm(p);

  if (typeof dev.changeFanSpeed === 'function') {
    await dev.changeFanSpeed(rpm);
    return;
  }
  if (typeof dev.setFanSpeed === 'function') {
    await dev.setFanSpeed(rpm);
    return;
  }

  // Fallback: favorite level setter (0..16).
  if (typeof dev.setFavoriteLevel === 'function') {
    await dev.setFavoriteLevel(percentToFavoriteLevel(p));
    return;
  }

  // Generic fallback used by some bindings (expects 0..100).
  if (typeof dev.setSpeed === 'function') {
    await dev.setSpeed(p);
    return;
  }

  throw new Error(
    'Device does not expose a supported fan speed method (changeFanSpeed/setFanSpeed/setFavoriteLevel/setSpeed).',
  );
}

async function ensureMode(dev: any, desired: MODE): Promise<void> {
  if (typeof dev.mode !== 'function' || typeof dev.changeMode !== 'function') {
    return;
  }

  const currentMode = normalizeMode(await dev.mode());
  if (currentMode === desired) {
    return;
  }

  await dev.changeMode(desired);
}

export function add(
  device: DeviceProvider,
  service: Service,
  characteristic: typeof Characteristic.RotationSpeed,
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
        'get fan speed',
        async (dev) => getSpeedPercent(dev),
        { logFailure: false },
      )
      .then((value) => {
        cachedValue = clamp01to100(normalizeNumber(value));
        service.updateCharacteristic(characteristic, cachedValue);
      })
      .catch(() => {
        // Keep cachedValue.
      })
      .finally(() => {
        refreshInFlight = null;
        nextRefreshAfterMs = Date.now() + 10_000;
      });
  };
  // Ensure HomeKit bounds and stable slider behavior.
  service.getCharacteristic(characteristic).setProps({
    minValue: 0,
    maxValue: 100,
    minStep: 1,
  });

  // Re-attach event listeners after every reconnect.
  device.onConnected((dev) => {
    if (!dev || typeof (dev as any).on !== 'function') {
      return;
    }

    // IMPORTANT: fanSpeedChanged often emits RPM, while favoriteLevelChanged emits a small level number.
    const updateFromRpm = (raw: any) => {
      cachedValue = rpmToPercent(normalizeNumber(raw));
      service.updateCharacteristic(characteristic, cachedValue);
    };
    const updateFromFavoriteLevel = (raw: any) => {
      cachedValue = favoriteLevelToPercent(normalizeNumber(raw));
      service.updateCharacteristic(characteristic, cachedValue);
    };

    // Different models / miio versions may emit different events.
    (dev as any).on('fanSpeedChanged', updateFromRpm);
    (dev as any).on('favoriteLevelChanged', updateFromFavoriteLevel);

    // Some versions emit generic events; keep a safe fallback.
    (dev as any).on('fanSpeed', updateFromRpm);
    (dev as any).on('favoriteLevel', updateFromFavoriteLevel);
  });

  return service
    .getCharacteristic(characteristic)
    .onGet(async () => {
      scheduleRefresh();
      return cachedValue;
    })
    .onSet(async (newSpeed) => {
      // HomeKit uses 0..100.
      const percent = clamp01to100(normalizeNumber(newSpeed));

      await device.run('set fan speed', async (dev) => {
        // Most models require manual mode ("none") for RPM changes.
        // Some models accept changes only in FAVORITE mode. We try BOTH, falling back gracefully.
        try {
          await ensureMode(dev, MODE.NONE);
          await setSpeedFromPercent(dev, percent);
        } catch (err) {
          // Fallback: favorite mode (best effort).
          await ensureMode(dev, MODE.FAVORITE);
          await setSpeedFromPercent(dev, percent);
        }
      });

      cachedValue = percent;
      service.updateCharacteristic(characteristic, cachedValue);
    });
}
