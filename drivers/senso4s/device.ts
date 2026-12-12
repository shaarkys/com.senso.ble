import Homey from 'homey';
import { bleWork, failureKind } from '../../lib/ble';
import {
  ANOMALY_NAMES,
  AnomalyType,
  CHAR_CONFIG_UUID,
  CHAR_HISTORY_UUID,
  CHAR_LEVEL_UUID,
  CHAR_SETUP_DATE_UUID,
  DEFAULT_CONNECTION_INTERVAL_MINUTES,
  DEFAULT_GAS_CAPACITY_KG,
  DEFAULT_LOW_LEVEL_THRESHOLD,
  ERROR_DESCRIPTIONS,
  MIN_CONNECTION_INTERVAL_MINUTES,
  PLUS_CHAR_TEMPERATURE_UUID,
  PLUS_SERVICE_UUID,
  SERVICE_UUID,
  USAGE_MODE_NAMES,
  interpretLevelByte,
  parseAdvertisement,
  parseCylinderConfig,
  parseHistoryData,
  parsePlusTemperature,
  parseSetupDate,
} from '../../lib/senso4s';

const REQUIRED_CAPABILITIES = [
  'measure_battery',
  'alarm_connectivity',
  'alarm_tank_empty',
  'alarm_needs_calibration',
  'alarm_device_error',
  'measure_gas_level',
  'measure_gas_remaining',
  'measure_gas_level_delta',
  'measure_gas_level_delta_hour',
  'measure_rssi',
  'meter_update_method',
];

const PLUS_MODEL_CAPABILITIES = [
  'measure_temperature',
  'alarm_senso_anomaly',
  'alarm_temperature_anomaly',
  'alarm_incline_anomaly',
  'alarm_motion',
];

const MIN_ACTIVE_CONNECTION_RSSI = -85;
const ACTIVE_READ_TIMEOUT_MS = 45 * 1000;
const BLE_CLEANUP_TIMEOUT_MS = 5 * 1000;

const TRUE_ALARM_TRIGGER_BY_CAPABILITY: Record<string, string> = {
  alarm_tank_empty: 'tank_empty',
  alarm_needs_calibration: 'needs_calibration',
  alarm_device_error: 'device_error',
  alarm_senso_anomaly: 'senso_anomaly',
  alarm_temperature_anomaly: 'temperature_anomaly',
  alarm_incline_anomaly: 'incline_anomaly',
  alarm_motion: 'motion_detected',
};

type DeviceSettings = {
  connection_interval_minutes?: number;
  gas_capacity_kg?: number;
  low_level_threshold?: number;
};

type BleAdvertisementLike = {
  uuid: string;
  address: string;
  localName: string;
  rssi: number;
  serviceUuids: string[];
  manufacturerData?: Buffer;
  timestamp?: number;
};

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

module.exports = class Senso4sDevice extends Homey.Device {
  private advertisementTimer: NodeJS.Timeout | null = null;
  private connectionTimer: NodeJS.Timeout | null = null;
  private advertisementSubscription: { uuid: string; unsubscribe: () => Promise<void> } | null = null;
  private advertisementSubscriptionOperation: Promise<void> | null = null;
  private refreshingSubscription = false;
  private subscriptionWait?: AbortController;
  private activeReadOperation: Promise<void> | null = null;
  private activeReadAttemptId = 0;
  private activeReadCancellation: { attemptId: number; cancel: (reason: string) => void } | null = null;
  private activePeripheral: { attemptId: number; peripheral: Homey.BlePeripheral } | null = null;
  private shutdownOperation: Promise<void> | null = null;
  private shuttingDown = false;
  private gasCapacityKg = DEFAULT_GAS_CAPACITY_KG;
  private lowLevelThreshold = DEFAULT_LOW_LEVEL_THRESHOLD;
  private connectionIntervalMinutes = DEFAULT_CONNECTION_INTERVAL_MINUTES;
  private lastDecodedAdvertisementAt = 0;
  private headerAnomalies: AnomalyType[] = [];
  private lastCommunicationAt = 0;
  private monitoringStartedAt = 0;
  private freshnessTimer: NodeJS.Timeout | null = null;
  private lookup?: Promise<Homey.BleAdvertisement>;
  private polling = false;
  private draining = false;
  private pendingAdvertisement?: {
    data: NonNullable<ReturnType<typeof parseAdvertisement>>;
    rssi: number;
    levelSuperseded?: boolean;
  };

  private publishing = Promise.resolve();
  private sdkRead?: Promise<void>;
  private disconnecting?: Promise<void>;
  private releasePeripheral?: () => void;
  private controller?: AbortController;
  private readonly diagnostics = new Map<string, number>();
  private checkingConnectivity = false;
  private initialized = false;
  private readonly deprecatedCapabilities = [
    'alarm_battery',
  ];

  async onInit() {
    if (this.initialized || this.shuttingDown) return;
    this.initialized = true;
    try {
      await this.initialize();
    } catch (error) {
      await this.shutdownBleLifecycle('initialization failed');
      throw error;
    }
  }

  private async initialize() {
    await this.ensureCapabilities();
    await this.removeDeprecatedCapabilities();
    const store = this.getStore();
    if (typeof store.isPlusModel === 'boolean') {
      await this.syncPlusModelCapabilities(store.isPlusModel);
    }
    this.loadSettings();
    if (this.shuttingDown) return;
    this.monitoringStartedAt = Date.now();
    this.scheduleFreshnessCheck();
    this.startTimers();
    // A pending registration must not prevent polling, or keep Homey waiting for readiness.
    this.startAdvertisementSubscription().catch((error) => this.reportFailure('subscription', error));
    this.updateFromAdvertisement(true).catch((error) => this.reportFailure('initial poll', error));
  }

  async onAdded() {
    this.log('Senso4s device has been added');
  }

  async onSettings({
    newSettings,
    changedKeys,
  }: {
    oldSettings: DeviceSettings;
    newSettings: DeviceSettings;
    changedKeys: string[];
  }): Promise<string | void> {
    this.loadSettings(newSettings);

    if (changedKeys.includes('connection_interval_minutes')) {
      this.startTimers();
      this.scheduleFreshnessCheck();
      if (this.lastCommunicationAt) await this.checkConnectivity();
    }

    await this.recalculateDerivedValues();
  }

  async onRenamed() {
    this.log('Senso4s device was renamed');
  }

  async onDeleted() {
    this.log('Senso4s device has been deleted');
    await this.shutdownBleLifecycle('device deleted');
  }

  async onUninit() {
    await this.shutdownBleLifecycle('device uninitialized');
  }

  private async ensureCapabilities() {
    for (const capability of REQUIRED_CAPABILITIES) {
      if (!this.hasCapability(capability)) {
        await this.addCapability(capability);
      }
    }
  }

  private async removeDeprecatedCapabilities() {
    for (const capability of this.deprecatedCapabilities) {
      if (this.hasCapability(capability)) {
        this.log(`Removing deprecated capability ${capability}`);
        await this.removeCapability(capability);
      }
    }
  }

  private async syncPlusModelCapabilities(isPlusModel: boolean) {
    for (const capability of PLUS_MODEL_CAPABILITIES) {
      if (this.shuttingDown) return;
      if (isPlusModel && !this.hasCapability(capability)) {
        this.log(`Adding Plus capability ${capability}`);
        await this.addCapability(capability);
      } else if (!isPlusModel && this.hasCapability(capability)) {
        this.log(`Removing Plus capability ${capability}`);
        await this.removeCapability(capability);
      }
    }
  }

  private loadSettings(settings: DeviceSettings = this.getSettings() as DeviceSettings) {
    this.connectionIntervalMinutes = Math.max(
      MIN_CONNECTION_INTERVAL_MINUTES,
      Number(settings.connection_interval_minutes) || DEFAULT_CONNECTION_INTERVAL_MINUTES,
    );
    this.gasCapacityKg = Number(settings.gas_capacity_kg) || DEFAULT_GAS_CAPACITY_KG;
    this.lowLevelThreshold = Number(settings.low_level_threshold) || DEFAULT_LOW_LEVEL_THRESHOLD;
  }

  private startTimers() {
    this.clearTimers();
    if (this.shuttingDown) {
      return;
    }
    this.advertisementTimer = this.homey.setInterval(
      () => {
        if (this.advertisementSubscription && this.hasFreshDecodedAdvertisement()
          && Date.now() - this.lastDecodedAdvertisementAt < 600000) return;
        this.updateFromAdvertisement().catch((error) => this.reportFailure('poll', error));
      },
      this.advertisementSubscription ? 10 * 60 * 1000 : 60 * 1000,
    );
    this.connectionTimer = this.homey.setInterval(
      () => this.updateFromConnection().catch((error) => this.reportFailure('active read', error)),
      this.connectionIntervalMinutes * 60 * 1000,
    );
  }

  private async startAdvertisementSubscription() {
    if (this.shuttingDown || this.advertisementSubscription) {
      return;
    }

    if (this.advertisementSubscriptionOperation) {
      await this.advertisementSubscriptionOperation;
      return;
    }

    const homeyWithFeatures = this.homey as typeof this.homey & {
      hasFeature?: (feature: string) => boolean;
    };
    const supportsAdvertisementSubscriptions = homeyWithFeatures.hasFeature?.('ble-advertisements') === true;

    if (!supportsAdvertisementSubscriptions) {
      this.log('BLE advertisement subscriptions are not supported on this Homey, using find/discover fallback');
      return;
    }

    const ble = this.homey.ble as typeof this.homey.ble & {
      subscribeToAdvertisements?: (
        peripheralUuid: string,
        callback: (advertisement: BleAdvertisementLike) => void | Promise<void>,
      ) => Promise<void>;
      unsubscribeFromAdvertisements?: (peripheralUuid: string) => Promise<void>;
    };
    const { subscribeToAdvertisements, unsubscribeFromAdvertisements } = ble;

    if (typeof subscribeToAdvertisements !== 'function' || typeof unsubscribeFromAdvertisements !== 'function') {
      this.log('BLE advertisement subscribe/unsubscribe methods are unavailable in this SDK runtime, using find/discover fallback');
      return;
    }

    // Own the operation before resolving the peripheral or calling the SDK.
    const operation = Promise.resolve().then(async () => {
      try {
        if (this.shuttingDown) {
          return;
        }

        const storedUuid = this.getStore().peripheralUuid;
        // Homey peripheral UUIDs are MAC addresses without separators, not service UUIDs.
        const uuid = typeof storedUuid === 'string' && /^[0-9a-f]{12}$/i.test(storedUuid)
          ? storedUuid
          : (await this.findAdvertisement()).uuid;
        if (typeof uuid !== 'string' || !/^[0-9a-f]{12}$/i.test(uuid)) {
          throw new Error('Invalid BLE peripheral UUID: expected 12 hexadecimal characters from pairing or discovery');
        }
        if (this.shuttingDown) {
          return;
        }

        const wait = new AbortController();
        this.subscriptionWait = wait;
        const release = await bleWork(ble).acquireSubscription(uuid, wait.signal);
        this.subscriptionWait = undefined;
        if (this.shuttingDown || wait.signal.aborted) {
          release();
          return;
        }

        const unsubscribe = async () => {
          try {
            await unsubscribeFromAdvertisements.call(ble, uuid);
          } finally {
            release();
          }
        };
        const registration = { uuid, unsubscribe };
        try {
          await subscribeToAdvertisements.call(ble, uuid, async (advertisement) => {
            if (this.shuttingDown || this.advertisementSubscription !== registration
              || !this.isAdvertisementForThisDevice(advertisement)) return;
            await this.handleAdvertisement(advertisement, 'subscription').catch((error) => {
              this.reportFailure('advertisement callback', error);
            });
          });
        } catch (error) {
          release();
          throw error;
        }

        if (this.shuttingDown || this.getStore().peripheralUuid !== uuid) {
          await this.settleWithTimeout(
            Promise.resolve().then(() => unsubscribe()),
            BLE_CLEANUP_TIMEOUT_MS,
            'Late BLE advertisement unsubscription',
          );
          return;
        }

        this.advertisementSubscription = registration;
        if (this.advertisementTimer) {
          this.startTimers();
        }
        this.log('Subscribed to Senso4s BLE advertisements');
      } catch (error) {
        this.log('BLE advertisement subscription failed, using find/discover fallback', failureKind(error));
      }
    });
    this.advertisementSubscriptionOperation = operation;

    try {
      await operation;
    } finally {
      if (this.advertisementSubscriptionOperation === operation) {
        this.advertisementSubscriptionOperation = null;
        this.subscriptionWait = undefined;
      }
    }
  }

  private async refreshAdvertisementSubscription() {
    if (this.refreshingSubscription || this.shuttingDown) return;
    this.refreshingSubscription = true;
    try {
      if (this.advertisementSubscriptionOperation) await this.advertisementSubscriptionOperation;
      while (!this.shuttingDown) {
        const requested = this.getStore().peripheralUuid;
        if (this.advertisementSubscription?.uuid === requested) return;
        if (this.advertisementSubscription) {
          const stopping = this.stopAdvertisementSubscription();
          this.startTimers();
          await stopping;
        }
        await this.startAdvertisementSubscription();
        // Reconcile only an identity change that arrived during registration.
        // A failed attempt for the current UUID stays on polling.
        if (this.getStore().peripheralUuid === requested) return;
      }
    } finally {
      this.refreshingSubscription = false;
    }
  }

  private async stopAdvertisementSubscription() {
    if (!this.advertisementSubscription) {
      return;
    }

    const { unsubscribe } = this.advertisementSubscription;
    this.advertisementSubscription = null;
    await this.settleWithTimeout(
      Promise.resolve().then(() => unsubscribe()),
      BLE_CLEANUP_TIMEOUT_MS,
      'BLE advertisement unsubscription',
    );
  }

  private clearTimers() {
    if (this.advertisementTimer) {
      this.homey.clearInterval(this.advertisementTimer);
      this.advertisementTimer = null;
    }

    if (this.connectionTimer) {
      this.homey.clearInterval(this.connectionTimer);
      this.connectionTimer = null;
    }
  }

  private findAdvertisement() {
    if (!this.lookup) {
      this.lookup = this.lookupAdvertisement().finally(() => {
        this.lookup = undefined;
      });
    }
    return this.lookup;
  }

  private async lookupAdvertisement() {
    const { peripheralUuid } = this.getStore();
    const candidate = typeof peripheralUuid === 'string' && /^[0-9a-f]{12}$/i.test(peripheralUuid)
      ? peripheralUuid : this.getData().id;
    let match: Homey.BleAdvertisement | undefined;
    if (typeof candidate === 'string' && /^[0-9a-f]{12}$/i.test(candidate)) {
      try {
        const found = await this.homey.ble.find(candidate);
        if (this.isAdvertisementForThisDevice(found)) match = found;
      } catch (error) {
        this.diagnostic('find fallback', { cause: failureKind(error) });
      }
    }

    if (this.shuttingDown || (this.controller?.signal.aborted && !this.polling && !this.advertisementSubscriptionOperation)) {
      throw new Error('Lookup no longer needed');
    }
    if (!match) {
      const advertisements = await bleWork(this.homey.ble).discover(this.homey.ble);
      match = advertisements.find((item) => this.isAdvertisementForThisDevice(item));
    }
    if (!match || this.shuttingDown) throw new Error('No matching advertisement');
    if (match.uuid !== peripheralUuid && /^[0-9a-f]{12}$/i.test(match.uuid)) {
      await this.storeChanged('peripheralUuid', match.uuid);
      if (this.getStore().peripheralUuid === match.uuid && typeof peripheralUuid === 'string' && /^[0-9a-f]{12}$/i.test(peripheralUuid)) {
        this.subscriptionWait?.abort();
        this.refreshAdvertisementSubscription().catch((error) => this.reportFailure('subscription refresh', error));
      }
    }
    return match;
  }

  private isAdvertisementForThisDevice(advertisement: BleAdvertisementLike) {
    if (!advertisement || typeof advertisement.uuid !== 'string' || !advertisement.uuid) return false;
    const store = this.getStore();
    const target = String(store.address || this.getData().id || '').toUpperCase();
    const address = String(advertisement.address || '').toUpperCase();
    const matchesUuid = advertisement.uuid.toLowerCase() === String(store.peripheralUuid || '').toLowerCase();
    if (/^[0-9A-F]{12}$/.test(target) && advertisement.uuid.toUpperCase() === target) return true;
    if (target === '00:00:00:00:00:00') return matchesUuid;
    if (address && address === target) return true;
    const mac = parseAdvertisement(advertisement)?.macAddress;
    if (mac && mac !== '00:00:00:00:00:00' && (mac === target || mac === store.macAddress)) return true;
    return matchesUuid && (!address || !target || target === advertisement.uuid.toUpperCase());
  }

  private async updateFromAdvertisement(initial = false) {
    if (this.polling || this.shuttingDown) return;
    this.polling = true;
    const started = Date.now();
    try {
      // A stalled Homey publication must not suspend future fallback lookups.
      const advertisement = await this.findAdvertisement().finally(() => {
        this.polling = false;
      });
      if (this.shuttingDown) return;
      if (Date.now() - started >= this.freshnessMs()) {
        this.diagnostic('late poll discarded', { elapsedMs: Date.now() - started });
        await this.checkConnectivity();
        return;
      }
      if (this.lastCommunicationAt <= started) {
        await this.handleAdvertisement(advertisement, 'poll');
      }
      if (initial && !this.shuttingDown && Date.now() - started < ACTIVE_READ_TIMEOUT_MS) {
        await this.updateFromConnection(advertisement);
      }
    } catch (error) {
      if (this.shuttingDown) return;
      this.reportFailure('advertisement poll', error);
      await this.checkConnectivity();
    }
  }

  private async handleAdvertisement(advertisement: BleAdvertisementLike, source: 'poll' | 'subscription') {
    const parsed = parseAdvertisement(advertisement);
    if (this.shuttingDown) return;
    if (!parsed) {
      if (source === 'poll') await this.checkConnectivity();
      return;
    }
    const now = Date.now();
    // Only trust plausible epoch milliseconds, never extend a cached sample's age.
    const stamp = advertisement.timestamp;
    const seen = typeof stamp === 'number' && stamp > 1e12 && stamp <= now ? stamp : now;
    if (seen < this.lastCommunicationAt || now - seen >= this.freshnessMs()) return;
    this.lastDecodedAdvertisementAt = seen;
    this.headerAnomalies = parsed.headerAnomalies;
    this.recordCommunication(seen);
    this.diagnostic('advertisement', { source, ageMs: now - seen });

    // Keep at most one waiting snapshot while Homey processes a slow update.
    // SDK callbacks can reuse and mutate the same advertisement object.
    this.pendingAdvertisement = { data: parsed, rssi: advertisement.rssi };
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.pendingAdvertisement && !this.shuttingDown) {
        const next = this.pendingAdvertisement;
        this.pendingAdvertisement = undefined;
        await this.publish(async () => {
          if (this.shuttingDown) return;
          if (Number.isInteger(next.rssi) && next.rssi >= -100 && next.rssi < 0) {
            await this.setCapabilityValueIfChanged('measure_rssi', next.rssi)
              .catch((error) => this.reportFailure('advertisement RSSI', error));
          }
          if (!next.levelSuperseded) await this.setUpdateMethod('Advertisements');
          await this.applyParsedData(next.data);
        }).catch((error) => this.reportFailure('advertisement update', error));
      }
    } finally {
      this.draining = false;
    }
  }

  private publish(update: () => Promise<void>) {
    const operation = this.publishing.then(update);
    this.publishing = operation.catch(() => undefined);
    return operation;
  }

  private async updateFromConnection(advertisement?: Homey.BleAdvertisement) {
    if (this.shuttingDown || this.sdkRead || this.disconnecting) return;

    if (this.activeReadOperation) {
      this.log('Active BLE read skipped because the previous operation is still running');
      return;
    }

    const attemptId = ++this.activeReadAttemptId;
    const operation = this.runActiveRead(attemptId, advertisement);
    this.activeReadOperation = operation;

    try {
      await operation;
    } finally {
      if (this.activeReadOperation === operation) {
        this.activeReadOperation = null;
      }
    }
  }

  private async runActiveRead(attemptId: number, advertisement?: Homey.BleAdvertisement) {
    const started = Date.now();
    const controller = new AbortController();
    this.controller = controller;
    let cancelAttempt: (reason: string) => void = () => undefined;
    const cancellationPromise = new Promise<never>((_, reject) => {
      cancelAttempt = (reason) => {
        const error = new Error(reason) as Error & { code?: string };
        error.code = 'BLE_ACTIVE_READ_CANCELLED';
        reject(error);
      };
    });
    this.activeReadCancellation = { attemptId, cancel: cancelAttempt };

    let timeout: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeout = this.homey.setTimeout(() => {
        if (this.activeReadAttemptId === attemptId) {
          this.activeReadAttemptId += 1;
        }
        const error = new Error(`Active BLE read timed out after ${ACTIVE_READ_TIMEOUT_MS / 1000} seconds`) as Error & { code?: string };
        error.code = 'BLE_ACTIVE_READ_TIMEOUT';
        reject(error);
      }, ACTIVE_READ_TIMEOUT_MS);
    });

    // The local deadline only ends the caller's wait. Keep ownership of the
    // SDK work and disconnect independently until both have actually settled.
    this.sdkRead = this.performActiveRead(attemptId, advertisement).finally(() => {
      this.sdkRead = undefined;
      if (!this.isActiveReadAttempt(attemptId)) this.diagnostic('late read', { elapsedMs: Date.now() - started });
      this.releaseIfIdle();
    });
    try {
      await Promise.race([
        this.sdkRead,
        cancellationPromise,
        timeoutPromise,
      ]);
    } catch (error) {
      const activeReadError = (error || {}) as Error & { code?: string };
      if (activeReadError.code === 'BLE_ACTIVE_READ_CANCELLED') {
        this.log(`Active BLE read cancelled: ${activeReadError.message}`);
      } else {
        this.reportFailure('active read', activeReadError);
        this.checkConnectivity().catch((cause) => this.reportFailure('connectivity', cause));
      }
    } finally {
      if (timeout) {
        this.homey.clearTimeout(timeout);
      }
      if (this.activeReadCancellation?.attemptId === attemptId) {
        this.activeReadCancellation = null;
      }
      controller.abort();
      await this.cleanupActiveConnection(attemptId, 'active BLE read finished');
      this.releaseIfIdle();
      this.diagnostic('active read finished', { elapsedMs: Date.now() - started, attemptId });
    }
  }

  private async performActiveRead(attemptId: number, initial?: Homey.BleAdvertisement) {
    const advertisement = initial || await this.findAdvertisement();
    this.assertActiveReadAttempt(attemptId);
    if (advertisement.rssi <= MIN_ACTIVE_CONNECTION_RSSI) {
      await this.setUpdateMethod(this.hasFreshDecodedAdvertisement() ? 'Advertisements' : 'Waiting for advertisement');
      return;
    }

    const work = bleWork(this.homey.ble);
    const release = work.claim(advertisement.uuid);
    if (!release) return;
    this.releasePeripheral = release;
    const started = Date.now();
    const peripheral = await work.connect(advertisement, this.controller!.signal);
    this.diagnostic('connected', { setupAndQueueMs: Date.now() - started, attemptId });
    if (!this.isActiveReadAttempt(attemptId)) {
      await this.disconnectPeripheral(peripheral, 'late active BLE connection');
      this.assertActiveReadAttempt(attemptId);
    }
    this.activePeripheral = { attemptId, peripheral };
    this.assertActiveReadAttempt(attemptId);

    const config = await peripheral.read(SERVICE_UUID, CHAR_CONFIG_UUID)
      .then(parseCylinderConfig)
      .catch((error) => {
        this.reportFailure('configuration read', error);
        return null;
      });
    this.assertActiveReadAttempt(attemptId);
    if (config?.gasCapacityKg) {
      this.gasCapacityKg = config.gasCapacityKg;
      if (this.getSetting('gas_capacity_kg') !== config.gasCapacityKg) {
        await this.setSettings({ gas_capacity_kg: config.gasCapacityKg }).catch((error) => {
          this.reportFailure('persist configuration', error);
        });
        this.assertActiveReadAttempt(attemptId);
      }
    }

    const levelByte = await this.readLevelByte(peripheral, attemptId).catch((error) => {
      this.assertActiveReadAttempt(attemptId);
      this.reportFailure('level discovery', error);
      return null;
    });
    this.assertActiveReadAttempt(attemptId);
    if (typeof levelByte === 'number') await this.publishLevel(levelByte, attemptId);

    if (this.getStore().isPlusModel === true) {
      const temperature = await peripheral.read(PLUS_SERVICE_UUID, PLUS_CHAR_TEMPERATURE_UUID)
        .then(parsePlusTemperature).catch((error) => {
          this.reportFailure('temperature read', error);
          return null;
        });
      this.assertActiveReadAttempt(attemptId);
      if (typeof temperature === 'number') {
        this.recordCommunication(Date.now());
        await this.publish(async () => {
          this.assertActiveReadAttempt(attemptId);
          await this.setUpdateMethod('Active read');
          this.assertActiveReadAttempt(attemptId);
          await this.setCapabilityValueIfChanged('measure_temperature', temperature);
        });
        this.assertActiveReadAttempt(attemptId);
      }
    }

    const setupDate = await peripheral.read(SERVICE_UUID, CHAR_SETUP_DATE_UUID)
      .then(parseSetupDate).catch((error) => {
        this.reportFailure('setup date read', error);
        return null;
      });
    this.assertActiveReadAttempt(attemptId);
    if (setupDate) {
      await this.readHistory(peripheral, setupDate, attemptId);
      this.assertActiveReadAttempt(attemptId);
    }
    await this.checkConnectivity();
  }

  private async publishLevel(levelByte: number, attemptId: number) {
    this.assertActiveReadAttempt(attemptId);
    const level = interpretLevelByte(levelByte);
    if (level.gasLevelPercent !== null || level.needsCalibration || level.hasError || level.anomalies.length) {
      // Keep the queued advertisement usable until the GATT level is dispatched.
      // Later acknowledgments can cross the deadline without undoing that level.
      const older = this.pendingAdvertisement;
      if (this.hasFreshDecodedAdvertisement()) {
        level.anomalies = Array.from(new Set([...this.headerAnomalies, ...level.anomalies]));
      }
      this.recordCommunication(Date.now());
      await this.publish(async () => {
        this.assertActiveReadAttempt(attemptId);
        await this.setUpdateMethod('Active read');
        this.assertActiveReadAttempt(attemptId);
        await this.applyLevelInterpretation(level, attemptId, () => {
          if (!older) return;
          older.levelSuperseded = true;
          older.data = { ...older.data, ...level, gasLevelPercent: null };
        });
      });
      this.assertActiveReadAttempt(attemptId);
    }
  }

  private releaseIfIdle() {
    if (!this.sdkRead && !this.activePeripheral && !this.disconnecting) {
      this.releasePeripheral?.();
      this.releasePeripheral = undefined;
    }
  }

  private isActiveReadAttempt(attemptId: number) {
    return !this.shuttingDown && this.activeReadAttemptId === attemptId;
  }

  private assertActiveReadAttempt(attemptId: number) {
    if (this.isActiveReadAttempt(attemptId)) {
      if (this.activePeripheral?.peripheral.isConnected === false) throw new Error('Peripheral disconnected');
      return;
    }

    const error = new Error('Active BLE read is no longer current') as Error & { code?: string };
    error.code = 'BLE_ACTIVE_READ_CANCELLED';
    throw error;
  }

  private cancelActiveRead(reason: string) {
    const cancellation = this.activeReadCancellation;
    if (!cancellation) {
      return;
    }

    if (this.activeReadAttemptId === cancellation.attemptId) {
      this.activeReadAttemptId += 1;
    }
    this.activeReadCancellation = null;
    cancellation.cancel(reason);
  }

  private async cleanupActiveConnection(attemptId: number, reason: string) {
    const ownedPeripheral = this.activePeripheral;
    if (!ownedPeripheral || ownedPeripheral.attemptId !== attemptId) {
      return;
    }

    this.activePeripheral = null;
    await this.disconnectPeripheral(ownedPeripheral.peripheral, reason);
  }

  private async disconnectPeripheral(peripheral: Homey.BlePeripheral, reason: string) {
    const started = Date.now();
    this.disconnecting = Promise.resolve().then(() => peripheral.disconnect()).finally(() => {
      this.disconnecting = undefined;
      this.releaseIfIdle();
      this.diagnostic('disconnect settled', { reason, elapsedMs: Date.now() - started });
    });
    await this.settleWithTimeout(this.disconnecting, BLE_CLEANUP_TIMEOUT_MS, 'BLE peripheral disconnect');
  }

  private async settleWithTimeout(operation: Promise<unknown>, timeoutMs: number, description: string) {
    let timeout: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<void>((resolve) => {
      timeout = this.homey.setTimeout(() => {
        this.log(`${description} did not finish within ${timeoutMs / 1000} seconds; continuing cleanup`);
        resolve();
      }, timeoutMs);
    });

    await Promise.race([
      operation.catch((error: Error) => {
        this.log(`${description} failed`, failureKind(error));
      }),
      timeoutPromise,
    ]);

    if (timeout) {
      this.homey.clearTimeout(timeout);
    }
  }

  private async shutdownBleLifecycle(reason: string) {
    if (this.shutdownOperation) {
      return this.shutdownOperation;
    }

    this.shuttingDown = true;
    const { activeReadOperation } = this;
    this.cancelActiveRead(reason);
    this.controller?.abort();
    this.subscriptionWait?.abort();
    this.pendingAdvertisement = undefined;
    if (this.freshnessTimer) this.homey.clearTimeout(this.freshnessTimer);
    this.freshnessTimer = null;
    this.clearTimers();

    this.shutdownOperation = (async () => {
      await this.stopAdvertisementSubscription().catch((error: Error) => {
        this.log('BLE advertisement cleanup failed', failureKind(error));
      });
      const ownedAttemptId = this.activePeripheral?.attemptId;
      if (typeof ownedAttemptId === 'number') {
        await this.cleanupActiveConnection(ownedAttemptId, reason);
      }
      if (activeReadOperation) {
        await activeReadOperation.catch((error: Error) => {
          this.log('Active BLE read ended during shutdown', failureKind(error));
        });
      }
    })();

    return this.shutdownOperation;
  }

  private async readLevelByte(peripheral: Homey.BlePeripheral, attemptId: number) {
    const direct = await peripheral.read(SERVICE_UUID, CHAR_LEVEL_UUID)
      .catch((error) => {
        this.reportFailure('direct level read', error);
        return null;
      });
    this.assertActiveReadAttempt(attemptId);
    if (Buffer.isBuffer(direct) && direct.length) return direct[0];

    await this.readNotifications(peripheral, CHAR_LEVEL_UUID, attemptId, async (data) => {
      if (data.length) await this.publishLevel(data[0], attemptId);
    });
    return null;
  }

  private async readHistory(peripheral: Homey.BlePeripheral, setupDate: Date, attemptId: number) {
    await this.readNotifications(peripheral, CHAR_HISTORY_UUID, attemptId, async (data) => {
      const history = parseHistoryData(data, setupDate);
      const latest = history[history.length - 1];
      if (latest) {
        await this.setCapabilityValueIfChanged('measure_gas_remaining', round(latest.remainingGasKg, 2), attemptId);
      }
    });
  }

  private async readNotifications(
    peripheral: Homey.BlePeripheral,
    uuid: string,
    attemptId: number,
    publish: (data: Buffer) => Promise<void>,
  ) {
    const started = Date.now();
    const service = await peripheral.getService(SERVICE_UUID);
    this.assertActiveReadAttempt(attemptId);
    const characteristic = await service.getCharacteristic(uuid);
    this.assertActiveReadAttempt(attemptId);

    const history = uuid === CHAR_HISTORY_UUID;
    this.diagnostic(history ? 'history discovery' : 'level discovery', { elapsedMs: Date.now() - started });
    const chunks: Buffer[] = [];
    const { signal } = this.controller!;
    let finish!: () => void;
    let settled = false;
    let quietTimer: NodeJS.Timeout | undefined;
    const response = new Promise<void>((resolve) => {
      finish = () => {
        if (settled) return;
        settled = true;
        this.homey.clearTimeout(timer);
        if (quietTimer) this.homey.clearTimeout(quietTimer);
        resolve();
      };
    });
    const timer = this.homey.setTimeout(() => {
      if (!settled) this.reportFailure(history ? 'history notification' : 'level notification', { code: 'BLE_RESPONSE_TIMEOUT' });
      finish();
    }, 5000);
    signal.addEventListener('abort', finish, { once: true });
    try {
      // Do not race an unsubscribe against pending registration or a history request.
      await characteristic.subscribeToNotifications((data: Buffer) => {
        if (settled || !this.isActiveReadAttempt(attemptId) || !Buffer.isBuffer(data) || !data.length) return;
        chunks.push(data);
        if (!history) {
          finish();
        } else {
          if (quietTimer) this.homey.clearTimeout(quietTimer);
          quietTimer = this.homey.setTimeout(finish, 1000);
        }
      });
      this.assertActiveReadAttempt(attemptId);
      if (history && !settled) await characteristic.write(Buffer.from([0x00, 0x00]));
      await response;
    } catch (error) {
      this.reportFailure(history ? 'history request' : 'level subscription', error);
      chunks.length = 0;
    } finally {
      finish();
      signal.removeEventListener('abort', finish);
    }
    // Publish a received sample without waiting for cleanup. The next GATT
    // step and release of ownership must still wait for the real unsubscribe.
    const cleanup = Promise.resolve().then(() => characteristic.unsubscribeFromNotifications())
      .catch((error) => this.reportFailure('notification cleanup', error));
    try {
      this.assertActiveReadAttempt(attemptId);
      if (chunks.length) await publish(Buffer.concat(chunks));
    } finally {
      await cleanup;
    }
  }

  private async storeChanged(key: string, value: unknown, attemptId?: number) {
    if (attemptId !== undefined) this.assertActiveReadAttempt(attemptId);
    if (this.shuttingDown || JSON.stringify(this.getStore()[key]) === JSON.stringify(value)) return;
    await this.setStoreValue(key, value).catch((error) => this.reportFailure('store update', error));
  }

  private async applyParsedData(parsed: NonNullable<ReturnType<typeof parseAdvertisement>>) {
    await this.syncPlusModelCapabilities(parsed.isPlusModel);
    await this.storeChanged('isPlusModel', parsed.isPlusModel);
    await this.storeChanged('usageMode', USAGE_MODE_NAMES[parsed.usageMode]);
    await this.storeChanged('anomalies', parsed.anomalies.map((anomaly) => ANOMALY_NAMES[anomaly]));
    await this.storeChanged('errorDescription', parsed.errorCode ? ERROR_DESCRIPTIONS[parsed.errorCode] : null);

    await this.setCapabilityValueIfChanged('measure_battery', parsed.errorCode === 0xfe ? 0 : parsed.batteryPercent);
    await this.applyLevelInterpretation(parsed);
  }

  private async applyLevelInterpretation(level: {
    gasLevelPercent: number | null;
    needsCalibration: boolean;
    hasError: boolean;
    errorCode?: number | null;
    anomalies: AnomalyType[];
  }, attemptId?: number, onCommit?: () => void) {
    if (level.gasLevelPercent === null) onCommit?.();
    await this.setCapabilityValueIfChanged('alarm_needs_calibration', level.needsCalibration, attemptId);
    await this.setCapabilityValueIfChanged('alarm_device_error', level.hasError, attemptId);

    if (this.hasCapability('alarm_senso_anomaly')) {
      await this.setCapabilityValueIfChanged('alarm_senso_anomaly', level.anomalies.length > 0, attemptId);
    }
    if (this.hasCapability('alarm_temperature_anomaly')) {
      await this.setCapabilityValueIfChanged('alarm_temperature_anomaly', level.anomalies.includes(AnomalyType.TEMPERATURE), attemptId);
    }
    if (this.hasCapability('alarm_incline_anomaly')) {
      await this.setCapabilityValueIfChanged('alarm_incline_anomaly', level.anomalies.includes(AnomalyType.INCLINE), attemptId);
    }
    if (this.hasCapability('alarm_motion')) {
      await this.setCapabilityValueIfChanged('alarm_motion', level.anomalies.includes(AnomalyType.MOTION), attemptId);
    }

    if (typeof level.gasLevelPercent === 'number') {
      await this.publishGasLevel(level.gasLevelPercent, attemptId, onCommit);
    }
  }

  private async settleLevelWrites(writes: Promise<void>[]) {
    // A rejection must not release the publication queue ahead of a delayed store write.
    const failures: unknown[] = [];
    await Promise.all(writes.map((write) => write.catch((error) => {
      failures.push(error);
    })));
    if (failures.length) throw failures[0];
  }

  private async publishGasLevel(gasLevelPercent: number, attemptId?: number, onCommit?: () => void) {
    const commit = () => {
      if (attemptId !== undefined) this.assertActiveReadAttempt(attemptId);
      onCommit?.();
      return this.settleLevelWrites([
        this.setCapabilityValueIfChanged('measure_gas_level', gasLevelPercent, attemptId),
        this.recalculateDerivedValues(gasLevelPercent, attemptId),
      ]);
    };
    const store = this.getStore();
    const previousGasLevel = typeof store.lastGasLevelPercent === 'number'
      ? store.lastGasLevelPercent
      : null;
    const previousTimestamp = typeof store.lastGasLevelAt === 'number'
      ? store.lastGasLevelAt
      : null;
    const now = Date.now();

    if (previousGasLevel === null || previousTimestamp === null) {
      await this.settleLevelWrites([
        commit(),
        this.storeChanged('lastGasLevelPercent', gasLevelPercent, attemptId),
        this.storeChanged('lastGasLevelAt', now, attemptId),
      ]);
      return;
    }

    if (previousGasLevel === gasLevelPercent) {
      await commit();
      return;
    }

    const delta = gasLevelPercent - previousGasLevel;
    const elapsedHours = Math.max((now - previousTimestamp) / 3600000, 1 / 60);
    const deltaPerHour = delta / elapsedHours;

    this.diagnostic('gas level change', {
      previousGasLevelPercent: previousGasLevel,
      gasLevelPercent,
      deltaPercentPoints: delta,
      elapsedHours: round(elapsedHours, 3),
      deltaPercentPointsPerHour: round(deltaPerHour, 2),
    });

    await this.setCapabilityValueIfChanged('measure_gas_level_delta', delta, attemptId);
    await this.setCapabilityValueIfChanged('measure_gas_level_delta_hour', round(deltaPerHour, 2), attemptId);
    // Dispatch level, comparison baseline and Flow together. A delayed acknowledgment
    // must not let an older snapshot fire a reverse change after the deadline.
    await this.settleLevelWrites([
      commit(),
      this.storeChanged('lastGasLevelPercent', gasLevelPercent, attemptId),
      this.storeChanged('lastGasLevelAt', now, attemptId),
      this.triggerGasLevelChangedFlow({
        gas_level: gasLevelPercent,
        previous_gas_level: previousGasLevel,
        delta,
        delta_per_hour: round(deltaPerHour, 2),
        elapsed_hours: round(elapsedHours, 2),
      }),
    ]);
  }

  private async recalculateDerivedValues(gasLevel = this.getCapabilityValue('measure_gas_level'), attemptId?: number) {
    if (typeof gasLevel !== 'number') {
      return;
    }

    await this.settleLevelWrites([
      this.setCapabilityValueIfChanged('measure_gas_remaining', round((gasLevel / 100) * this.gasCapacityKg, 2), attemptId),
      this.setCapabilityValueIfChanged('alarm_tank_empty', gasLevel <= this.lowLevelThreshold, attemptId),
    ]);
  }

  private freshnessMs() {
    return this.connectionIntervalMinutes * 60000;
  }

  private hasFreshDecodedAdvertisement() {
    return this.lastDecodedAdvertisementAt > 0 && Date.now() - this.lastDecodedAdvertisementAt < this.freshnessMs();
  }

  private recordCommunication(at: number) {
    const first = !this.lastCommunicationAt;
    this.lastCommunicationAt = Math.max(at, this.lastCommunicationAt);
    if (first || !this.freshnessTimer) this.scheduleFreshnessCheck();
    // Communication can recover even while an unrelated Homey write is stalled.
    this.checkConnectivity().catch((error) => this.reportFailure('connectivity', error));
  }

  private scheduleFreshnessCheck() {
    if (this.freshnessTimer) this.homey.clearTimeout(this.freshnessTimer);
    this.freshnessTimer = null;
    const baseline = this.lastCommunicationAt || this.monitoringStartedAt;
    if (this.shuttingDown || !baseline) return;
    const remaining = baseline + this.freshnessMs() - Date.now();
    if (remaining <= 0) {
      this.checkConnectivity().catch((error) => this.reportFailure('connectivity', error));
      return;
    }
    this.freshnessTimer = this.homey.setTimeout(() => {
      this.freshnessTimer = null;
      this.scheduleFreshnessCheck();
    }, remaining);
  }

  private async checkConnectivity() {
    if (this.shuttingDown || this.checkingConnectivity) return;
    this.checkingConnectivity = true;
    const stale = () => !this.lastCommunicationAt || Date.now() - this.lastCommunicationAt >= this.freshnessMs();
    try {
      let value;
      do {
        value = stale();
        await this.setCapabilityValueIfChanged('alarm_connectivity', value);
      } while (!this.shuttingDown && value !== stale());
    } finally {
      this.checkingConnectivity = false;
    }
  }

  private shouldLog(operation: string) {
    const now = Date.now();
    const previous = this.diagnostics.get(operation);
    if (previous !== undefined && now - previous < 60000) return false;
    this.diagnostics.set(operation, now);
    return true;
  }

  private diagnostic(operation: string, details: Record<string, unknown>) {
    if (this.homey.env?.BLE_DEBUG !== '1' || !this.shouldLog(operation)) return;
    this.log('BLE', operation, { ...details, ...bleWork(this.homey.ble).stats() });
  }

  private reportFailure(operation: string, error: unknown) {
    if (!this.shuttingDown && this.shouldLog(operation)) this.error('BLE', operation, failureKind(error));
  }

  private async setUpdateMethod(method: string) {
    await this.setCapabilityValueIfChanged('meter_update_method', method);
  }

  private async setCapabilityValueIfChanged(capability: string, value: boolean | number | string | null, attemptId?: number) {
    if (attemptId !== undefined) this.assertActiveReadAttempt(attemptId);
    if (this.shuttingDown || !this.hasCapability(capability)) {
      return;
    }

    const previousValue = this.getCapabilityValue(capability);
    if (previousValue === value) {
      return;
    }

    await this.setCapabilityValue(capability, value);
    // Finish an accepted alarm transition even if the BLE deadline passed during
    // the write. A subsequent identical reading will not trigger it again.
    if (!this.shuttingDown) await this.triggerAlarmFlowIfNeeded(capability, value);
    if (attemptId !== undefined) this.assertActiveReadAttempt(attemptId);
  }

  private async triggerAlarmFlowIfNeeded(capability: string, value: boolean | number | string | null) {
    if (value !== true) {
      return;
    }

    const triggerId = TRUE_ALARM_TRIGGER_BY_CAPABILITY[capability];
    if (!triggerId) {
      return;
    }

    await this.homey.flow.getDeviceTriggerCard(triggerId).trigger(this, {}, {}).catch(this.error);
  }

  private async triggerGasLevelChangedFlow(tokens: {
    gas_level: number;
    previous_gas_level: number;
    delta: number;
    delta_per_hour: number;
    elapsed_hours: number;
  }) {
    if (this.shuttingDown) return;
    await this.homey.flow.getDeviceTriggerCard('gas_level_changed').trigger(this, tokens, {}).catch(this.error);
  }

};
