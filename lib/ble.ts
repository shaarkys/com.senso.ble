import type Homey from 'homey';

type Manager = Homey.Device['homey']['ble'];

// One manager per app. No control over other apps or the OS adapter.
class BleWork {
  private scan?: Promise<Homey.BleAdvertisement[]>;
  private scanFailures = 0;
  private retryAt = 0;
  private readonly owners = new Set<string>();
  private readonly subscriptions = new Map<string, Set<() => void>>();
  private connecting = 0;
  private readonly waiting = new Set<() => void>();
  private sharedScans = 0;
  private scans = 0;

  discover(manager: Manager, pairing = false) {
    if (this.scan) {
      this.sharedScans += 1;
      return this.scan;
    }
    if (!pairing && Date.now() < this.retryAt) {
      return Promise.reject(new Error('Discovery backoff'));
    }

    // Pairing also accepts manufacturer-only frames. Filter locally in both paths.
    this.scans += 1;
    this.scan = Promise.resolve().then(() => manager.discover([])).then((results) => {
      this.scanFailures = 0;
      this.retryAt = 0;
      return results;
    }, (error) => {
      this.scanFailures = Math.min(5, this.scanFailures + 1);
      const delay = 5000 * (2 ** (this.scanFailures - 1));
      this.retryAt = Date.now() + Math.round(delay * (0.5 + Math.random() / 2));
      throw error;
    }).finally(() => {
      this.scan = undefined;
    });
    return this.scan;
  }

  stats() {
    return {
      scans: this.scans,
      sharedScans: this.sharedScans,
      scanning: Boolean(this.scan),
      backoffMs: Math.max(0, this.retryAt - Date.now()),
      connecting: this.connecting,
      queued: this.waiting.size,
      owned: this.owners.size,
    };
  }

  // Homey unsubscribes by UUID, so an older removal must settle before reuse.
  async acquireSubscription(uuid: string, signal: AbortSignal) {
    const key = uuid.toLowerCase();
    const waiting = this.subscriptions.get(key) || new Set<() => void>();
    if (this.subscriptions.has(key)) {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          waiting.delete(start);
          reject(new Error('Subscription wait cancelled'));
        };
        const start = () => {
          waiting.delete(start);
          signal.removeEventListener('abort', cancel);
          resolve();
        };
        waiting.add(start);
        signal.addEventListener('abort', cancel, { once: true });
      });
    } else {
      this.subscriptions.set(key, waiting);
    }
    return () => {
      const next = waiting.values().next().value;
      if (next) next();
      else this.subscriptions.delete(key);
    };
  }

  claim(uuid: string) {
    const key = uuid.toLowerCase();
    if (this.owners.has(key)) return null;
    this.owners.add(key);
    return () => this.owners.delete(key);
  }

  // Limit only outstanding connect calls. A single stuck link leaves a second lane.
  async connect(advertisement: Homey.BleAdvertisement, signal: AbortSignal) {
    if (this.connecting >= 2) {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          this.waiting.delete(start);
          reject(new Error('Setup cancelled'));
        };
        const start = () => {
          signal.removeEventListener('abort', cancel);
          this.waiting.delete(start);
          this.connecting += 1;
          resolve();
        };
        this.waiting.add(start);
        signal.addEventListener('abort', cancel, { once: true });
      });
    } else {
      this.connecting += 1;
    }
    try {
      if (signal.aborted) throw new Error('Setup cancelled');
      return await advertisement.connect();
    } finally {
      this.connecting -= 1;
      this.waiting.values().next().value?.();
    }
  }
}

const managers = new WeakMap<Manager, BleWork>();

export function bleWork(manager: Manager) {
  let work = managers.get(manager);
  if (!work) {
    work = new BleWork();
    managers.set(manager, work);
  }
  return work;
}

export function failureKind(error: unknown) {
  const { code, message } = (error || {}) as { code?: string; message?: string };
  if (code === 'BLE_ACTIVE_READ_TIMEOUT' || code === 'BLE_RESPONSE_TIMEOUT') return code;
  if (/Invalid BLE peripheral UUID/i.test(message || '')) return 'Invalid BLE peripheral UUID';
  if (/ServicesResolved/i.test(message || '')) return 'SDK ServicesResolved timeout';
  if (/authenticat|not authorized/i.test(message || '')) return 'authentication';
  if (/disconnected|not connected/i.test(message || '')) return 'disconnected';
  if (/timeout|timed out/i.test(message || '')) return 'SDK timeout';
  if (/not permitted|not supported/i.test(message || '')) return 'operation rejected';
  if (/backoff/i.test(message || '')) return 'discovery backoff';
  return typeof code === 'string' && /^(?:E[A-Z_]{2,30}|BLE_[A-Z_]{2,40})$/.test(code) ? code : 'operation failed';
}
