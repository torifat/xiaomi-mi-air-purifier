import {
  API,
  Logger,
  Service,
  AccessoryConfig,
  AccessoryPlugin,
} from 'homebridge';
import { isDefined } from './utils';
import { MiioDeviceConnection } from './device-connection';
import { add as addActive } from './characteristics/air-purifier/active';
import { add as addCurrentAirPurifierState } from './characteristics/air-purifier/current-air-purifier-state';
import { add as addTargetAirPurifierState } from './characteristics/air-purifier/target-air-purifier-state';
import { add as addFilterLifeLevel } from './characteristics/air-purifier/filter-life-level';
import {
  add as addFilterChangeIndication,
  DEFAULT_FILTER_CHANGE_THRESHOLD,
} from './characteristics/air-purifier/filter-change-indication';
import { add as addRotationSpeed } from './characteristics/air-purifier/rotation-speed';
import { add as addLockPhysicalControls } from './characteristics/air-purifier/lock-physical-controls';
import { add as addAirQuality } from './characteristics/air-quality';
import { add as addPm2_5Density } from './characteristics/pm2_5-density';
import { add as addCurrentTemperature } from './characteristics/current-temperature';
import { add as addCurrentRelativeHumidity } from './characteristics/current-relative-humidity';

// Log the plugin version once per Homebridge process.
// Homebridge instantiates this class once per configured accessory.
// Without this guard, the version line would be printed multiple times.
const PLUGIN_VERSION: string = (() => {
  try {
    // NOTE: at runtime this file lives in dist/, so "../package.json" resolves correctly.
    // We keep this as require() to avoid TypeScript JSON module settings.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('../package.json').version as string;
  } catch {
    return 'unknown';
  }
})();

let DID_LOG_PLUGIN_VERSION = false;

// Advanced/defensive defaults (can be overridden in config)
const DEFAULT_RETRY_DELAY_MS = 5000;
const DEFAULT_OPERATION_TIMEOUT_MS = 3500;
const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 0;

export interface XiaomiMiAirPurifierAccessoryConfig extends AccessoryConfig {
  token: string;
  address: string;
  enableAirQuality: boolean;
  enableTemperature: boolean;
  enableHumidity: boolean;
  enableFanSpeedControl: boolean;
  enableChildLockControl: boolean;
  filterChangeThreshold: number;

  // Advanced connection behaviour (optional)
  reconnectDelayMs?: number;
  operationTimeoutMs?: number;
  connectTimeoutMs?: number;
  keepAliveIntervalMs?: number;
}

function isValidConfig(
  config: AccessoryConfig,
): config is XiaomiMiAirPurifierAccessoryConfig {
  return !!config.token && !!config.address;
}

export class XiaomiMiAirPurifierAccessory implements AccessoryPlugin {
  private readonly name: string;
  protected readonly config?: XiaomiMiAirPurifierAccessoryConfig;

  // Single-device connection manager (per accessory)
  private readonly device?: MiioDeviceConnection;

  private readonly airPurifierService?: Service;
  private readonly accessoryInformationService?: Service;
  private readonly filterMaintenanceService?: Service;
  private readonly airQualitySensorService?: Service;
  private readonly temperatureSensorService?: Service;
  private readonly humiditySensorService?: Service;

  constructor(
    protected readonly log: Logger,
    config: AccessoryConfig,
    protected readonly api: API,
  ) {
    // Print plugin version once per Homebridge process to simplify debugging.
    // (Especially useful when multiple local builds are being installed.)
    if (!DID_LOG_PLUGIN_VERSION) {
      DID_LOG_PLUGIN_VERSION = true;
      this.log.info(`[homebridge-xiaomi-mi-air-purifier] Plugin version: v${PLUGIN_VERSION}`);
    }

    // Always set a name to keep TypeScript strict mode happy.
    // (Homebridge normally provides it, but treat it defensively.)
    this.name = (config as any).name ?? 'Xiaomi Mi Air Purifier';

    if (isValidConfig(config)) {
      this.config = config;

      const {
        Service: {
          AirPurifier,
          HumiditySensor,
          AirQualitySensor,
          TemperatureSensor,
          FilterMaintenance,
          AccessoryInformation,
        },
        Characteristic,
      } = api.hap;

      // Use the validated (configured) name.
      this.name = config.name;

      // Create a robust per-device connection manager.
      // This fixes the common issue where one purifier "freezes" after a brief Wi‑Fi drop
      // and only a Homebridge restart would recover it.
      const device = new MiioDeviceConnection(
        this.log,
        this.name,
        config.address,
        config.token,
        {
          retryDelayMs: config.reconnectDelayMs ?? DEFAULT_RETRY_DELAY_MS,
          operationTimeoutMs: config.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS,
          connectTimeoutMs: config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
          keepAliveIntervalMs: config.keepAliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS,
        },
      );
      this.device = device;

      // Air Purifier Service
      // Required characteristics
      this.airPurifierService = new AirPurifier(this.name);
      addActive(device, this.airPurifierService, Characteristic.Active);
      addCurrentAirPurifierState(
        device,
        this.airPurifierService,
        Characteristic.CurrentAirPurifierState,
      );
      addTargetAirPurifierState(
        device,
        this.airPurifierService,
        Characteristic.TargetAirPurifierState,
      );

      // Optional characteristics
      if (config.enableFanSpeedControl) {
        addRotationSpeed(
          device,
          this.airPurifierService,
          Characteristic.RotationSpeed,
        );
      }

      if (config.enableChildLockControl) {
        addLockPhysicalControls(
          device,
          this.airPurifierService,
          Characteristic.LockPhysicalControls,
        );
      }

      // Air Quality Sensor Service
      if (config.enableAirQuality) {
        this.airQualitySensorService = new AirQualitySensor(
          `Air Quality on ${this.name}`,
        );
        addAirQuality(
          device,
          this.airQualitySensorService,
          Characteristic.AirQuality,
        );
        addPm2_5Density(
          device,
          this.airQualitySensorService,
          Characteristic.PM2_5Density,
        );

        // FilterMaintenance service is the correct HomeKit place for filter characteristics.
        // (Previously this plugin incorrectly attached these to AirQualitySensor.)
        this.filterMaintenanceService = new FilterMaintenance(
          `Filter on ${this.name}`,
        );

        addFilterLifeLevel(
          device,
          this.filterMaintenanceService,
          Characteristic.FilterLifeLevel,
        );
        addFilterChangeIndication(
          device,
          this.filterMaintenanceService,
          Characteristic.FilterChangeIndication,
          {
            // Use nullish-coalescing instead of bitwise OR.
            filterChangeThreshold:
              config.filterChangeThreshold ?? DEFAULT_FILTER_CHANGE_THRESHOLD,
          },
        );
      }

      // Temperature Sensor Service
      if (config.enableTemperature) {
        this.temperatureSensorService = new TemperatureSensor(
          `Temperature on ${this.name}`,
        );

        addCurrentTemperature(
          device,
          this.temperatureSensorService,
          Characteristic.CurrentTemperature,
        );
      }

      // Humidity Sensor Service
      if (config.enableHumidity) {
        this.humiditySensorService = new HumiditySensor(
          `Humidity on ${this.name}`,
        );
        addCurrentRelativeHumidity(
          device,
          this.humiditySensorService,
          Characteristic.CurrentRelativeHumidity,
        );
      }

      // Device Info
      this.accessoryInformationService = new AccessoryInformation().setCharacteristic(
        Characteristic.Manufacturer,
        'Xiaomi Corporation',
      );

      log.info(`${this.name} finished initializing!`);
    } else {
      log.error('Your must provide IP address and token of the Air Purifier.');
    }
  }

  /*
   * This method is optional to implement. It is called when HomeKit ask to identify the accessory.
   * Typical this only ever happens at the pairing process.
   */
  identify() {
    this.log.info(`Identifying "${this.name}" @ ${this.config?.address}`);
  }

  /*
   * This method is called directly after creation of this instance.
   * It should return all services which should be added to the accessory.
   */
  getServices(): Service[] {
    return [
      this.airPurifierService,
      this.airQualitySensorService,
      this.temperatureSensorService,
      this.humiditySensorService,
      this.filterMaintenanceService,
      this.accessoryInformationService,
    ].filter(isDefined);
  }
}
