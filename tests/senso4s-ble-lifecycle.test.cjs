'use strict';

/* CommonJS keeps this regression harness outside the TypeScript production build. */

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

class MockDevice {}

const originalLoad = Module._load;
Module._load = function loadWithHomeyMock(request, parent, isMain) {
  if (request === 'homey') {
    return { Device: MockDevice, Driver: class {} };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const Senso4sDevice = require('../.homeybuild/drivers/senso4s/device.js');
const Senso4sDriver = require('../.homeybuild/drivers/senso4s/driver.js');
const { bleWork } = require('../.homeybuild/lib/ble.js');
Module._load = originalLoad;
const { SCAN_FILTER_UUID } = require('../.homeybuild/lib/senso4s.js');

const PERIPHERAL_UUID = 'aabbccddeeff';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createDevice() {
  const device = new Senso4sDevice();
  const timers = [];
  const intervals = [];
  const logs = [];
  const errors = [];
  const capabilityUpdates = [];

  device.homey = {
    ble: {},
    setTimeout(callback, delay) {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      timer.cleared = true;
    },
    setInterval(callback, delay) {
      const timer = { callback, delay, cleared: false };
      intervals.push(timer);
      return timer;
    },
    clearInterval(timer) {
      timer.cleared = true;
    },
  };
  device.log = (...args) => logs.push(args);
  device.error = (...args) => errors.push(args);
  device.setCapabilityValueIfChanged = async (capability, value) => {
    capabilityUpdates.push({ capability, value });
  };

  return {
    device,
    timers,
    intervals,
    logs,
    errors,
    capabilityUpdates,
    async fireTimer(delay) {
      let timer = null;
      for (let attempt = 0; attempt < 10 && !timer; attempt += 1) {
        timer = timers.find((candidate) => !candidate.cleared && candidate.delay === delay);
        if (!timer) {
          await flush();
        }
      }
      assert.ok(timer, `Expected an active ${delay} ms timer`);
      timer.cleared = true;
      timer.callback();
    },
  };
}

function createAdvertisementDevice() {
  const fixture = createDevice();
  const { device } = fixture;
  const store = { peripheralUuid: PERIPHERAL_UUID, address: 'AA:BB:CC:DD:EE:FF' };
  const advertisement = { uuid: PERIPHERAL_UUID, address: store.address, rssi: -50 };
  const subscriptions = [];
  const unsubscriptions = [];
  const handled = [];
  device.getStore = () => store;
  device.getData = () => ({ id: store.address });
  device.getSettings = () => ({});
  device.setStoreValue = async (key, value) => { store[key] = value; };
  device.ensureCapabilities = async () => undefined;
  device.removeDeprecatedCapabilities = async () => undefined;
  device.updateFromConnection = async () => undefined;
  device.handleAdvertisement = async (value, source) => { handled.push({ value, source }); };
  device.homey.hasFeature = (feature) => feature === 'ble-advertisements';
  device.homey.ble = {
    find: async () => advertisement,
    discover: async () => [advertisement],
    async subscribeToAdvertisements(uuid, callback) {
      assert.equal(this, device.homey.ble);
      assert.equal(typeof uuid, 'string');
      assert.match(uuid, /^[0-9a-f]{12}$/i);
      assert.equal(typeof callback, 'function');
      subscriptions.push({ uuid, callback });
      // SDK 1.7.0 resolves undefined, never an unsubscribe function.
    },
    async unsubscribeFromAdvertisements(uuid) {
      assert.equal(this, device.homey.ble);
      assert.equal(typeof uuid, 'string');
      unsubscriptions.push(uuid);
    },
  };
  return { ...fixture, store, advertisement, subscriptions, unsubscriptions, handled };
}

function drain() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

test('coalesces concurrent active BLE reads into one operation', async () => {
  const { device } = createDevice();
  const activeRead = deferred();
  let performCalls = 0;

  device.performActiveRead = async () => {
    performCalls += 1;
    await activeRead.promise;
  };

  const first = device.updateFromConnection();
  const second = device.updateFromConnection();
  assert.equal(performCalls, 1);

  activeRead.resolve();
  await Promise.all([first, second]);

  assert.equal(performCalls, 1);
  assert.equal(device.activeReadOperation, null);
});

test('active-read deadline releases caller but retains ownership while SDK read and disconnect are pending', async () => {
  const {
    device,
    capabilityUpdates,
    fireTimer,
  } = createDevice();
  let disconnectCalls = 0;

  device.performActiveRead = async (attemptId) => {
    device.activePeripheral = {
      attemptId,
      peripheral: {
        disconnect() {
          disconnectCalls += 1;
          return new Promise(() => undefined);
        },
      },
    };
    await new Promise(() => undefined);
  };

  const update = device.updateFromConnection();
  await fireTimer(45_000);
  await flush();
  await fireTimer(5_000);
  await update;

  assert.equal(disconnectCalls, 1);
  assert.equal(device.activePeripheral, null);
  assert.equal(device.activeReadOperation, null);
  assert.ok(device.sdkRead);
  assert.ok(device.disconnecting);
  await device.updateFromConnection();
  assert.equal(device.activeReadAttemptId, 2);
  assert.deepEqual(capabilityUpdates.at(-1), {
    capability: 'alarm_connectivity',
    value: true,
  });
});

test('disconnects a peripheral that arrives after its active-read deadline', async () => {
  const { device, fireTimer } = createDevice();
  const connection = deferred();
  let disconnectCalls = 0;

  device.findAdvertisement = async () => ({
    uuid: 'late-peripheral',
    address: 'AA:BB:CC:DD:EE:FF',
    rssi: -50,
    connect: () => connection.promise,
  });
  device.setUpdateMethod = async () => undefined;

  const update = device.updateFromConnection();
  await flush();
  await fireTimer(45_000);
  await update;

  connection.resolve({
    disconnect: async () => {
      disconnectCalls += 1;
    },
  });
  await drain();

  assert.equal(disconnectCalls, 1);
  assert.equal(device.activePeripheral, null);
});

test('level-notification cleanup cannot block the active read forever', async () => {
  const { device, fireTimer } = createDevice();
  let unsubscribeCalls = 0;
  const characteristic = {
    subscribeToNotifications: async () => undefined,
    unsubscribeFromNotifications() {
      unsubscribeCalls += 1;
      return new Promise(() => undefined);
    },
  };
  const peripheral = {
    read: async () => {
      throw new Error('direct read unavailable');
    },
    getService: async () => ({
      getCharacteristic: async () => characteristic,
    }),
  };

  peripheral.disconnect = async () => {};
  const read = device.updateFromConnection({ uuid: PERIPHERAL_UUID, connect: async () => peripheral });
  await drain();
  await fireTimer(5_000);
  await drain();
  await fireTimer(45_000);
  await read;
  assert.ok(device.sdkRead);
  assert.equal(bleWork(device.homey.ble).stats().owned, 1);
  assert.equal(unsubscribeCalls, 1);
});

test('shutdown cancels and awaits the active read while disconnecting once', async () => {
  const { device } = createDevice();
  let disconnectCalls = 0;

  device.performActiveRead = async (attemptId) => {
    device.activePeripheral = {
      attemptId,
      peripheral: {
        disconnect: async () => {
          disconnectCalls += 1;
        },
      },
    };
    await new Promise(() => undefined);
  };

  const update = device.updateFromConnection();
  await flush();
  await device.shutdownBleLifecycle('test shutdown');
  await update;

  assert.equal(disconnectCalls, 1);
  assert.equal(device.shuttingDown, true);
  assert.equal(device.activePeripheral, null);
  assert.equal(device.activeReadOperation, null);
});

test('initialization cannot restart timers after concurrent shutdown', async () => {
  const { device } = createDevice();
  const activeRead = deferred();
  let startTimerCalls = 0;

  device.getData = () => ({ id: 'senso4s' });
  device.getStore = () => ({});
  device.ensureCapabilities = async () => activeRead.promise;
  device.removeDeprecatedCapabilities = async () => undefined;
  device.loadSettings = () => undefined;
  device.startAdvertisementSubscription = async () => undefined;
  device.updateFromAdvertisement = async () => undefined;
  device.updateFromConnection = async () => activeRead.promise;
  device.startTimers = () => {
    startTimerCalls += 1;
  };

  const initialization = device.onInit();
  await flush();
  await device.shutdownBleLifecycle('test shutdown during initialization');
  activeRead.resolve();
  await initialization;

  assert.equal(startTimerCalls, 0);
  assert.equal(device.shuttingDown, true);
});

test('late advertisement subscription is boundedly removed after shutdown', async () => {
  const { device, fireTimer, subscriptions, unsubscriptions, handled, advertisement, logs } = createAdvertisementDevice();
  const subscription = deferred();
  const subscribe = device.homey.ble.subscribeToAdvertisements;
  device.homey.ble.subscribeToAdvertisements = async function delayedSubscribe(uuid, callback) {
    await subscribe.call(this, uuid, callback);
    await subscription.promise;
  };
  device.homey.ble.unsubscribeFromAdvertisements = async (uuid) => {
    unsubscriptions.push(uuid);
    await new Promise(() => undefined);
  };

  const start = device.startAdvertisementSubscription();
  await flush();
  assert.equal(subscriptions.length, 1);
  await device.shutdownBleLifecycle('test shutdown before subscription resolves');
  subscription.resolve();
  await subscriptions[0].callback(advertisement);
  await flush();
  await fireTimer(5_000);
  await start;

  assert.deepEqual(unsubscriptions, [PERIPHERAL_UUID]);
  assert.equal(device.advertisementSubscription, null);
  assert.equal(device.advertisementSubscriptionOperation, null);
  assert.equal(handled.length, 0);
  assert.ok(logs.some(([message]) => message.includes('Late BLE advertisement unsubscription did not finish')));
});

test('subscribes with the paired UUID string and treats an undefined result as success', async () => {
  const { device, subscriptions, advertisement, handled, store } = createAdvertisementDevice();
  device.homey.ble.find = async () => { throw new Error('Stored UUID needs no lookup'); };
  await device.startAdvertisementSubscription();

  assert.equal(subscriptions.length, 1);
  assert.equal(subscriptions[0].uuid, store.peripheralUuid);
  assert.notEqual(subscriptions[0].uuid, device.getData().id);
  assert.notEqual(subscriptions[0].uuid, SCAN_FILTER_UUID);
  assert.equal(device.advertisementSubscription.uuid, PERIPHERAL_UUID);
  await subscriptions[0].callback(advertisement);
  await subscriptions[0].callback({ uuid: '001122334455', address: '00:11:22:33:44:55' });
  assert.deepEqual(handled, [{ value: advertisement, source: 'subscription' }]);
  device.startTimers();
  assert.equal(device.advertisementTimer.delay, 600_000);
});

test('explicitly unsubscribes once using the registered UUID even after the store changes', async () => {
  const { device, store, unsubscriptions } = createAdvertisementDevice();
  await device.startAdvertisementSubscription();
  store.peripheralUuid = '001122334455';
  await Promise.all([device.stopAdvertisementSubscription(), device.stopAdvertisementSubscription()]);

  assert.deepEqual(unsubscriptions, [PERIPHERAL_UUID]);
  assert.equal(device.advertisementSubscription, null);
});

for (const scenario of ['no feature API', 'unsupported', 'missing subscribe', 'missing unsubscribe', 'rejected', 'throws']) {
  test(`initialization keeps find/discover polling when subscription is ${scenario}`, async () => {
    const { device, subscriptions, unsubscriptions, advertisement, handled, logs } = createAdvertisementDevice();
    let findCalls = 0;
    let discoverCalls = 0;
    let activeReads = 0;
    if (scenario === 'no feature API') delete device.homey.hasFeature;
    if (scenario === 'unsupported') device.homey.hasFeature = () => false;
    if (scenario === 'missing subscribe') delete device.homey.ble.subscribeToAdvertisements;
    if (scenario === 'missing unsubscribe') delete device.homey.ble.unsubscribeFromAdvertisements;
    if (scenario === 'rejected') {
      device.homey.ble.subscribeToAdvertisements = async () => { throw new Error('registration rejected'); };
    }
    if (scenario === 'throws') {
      device.homey.ble.subscribeToAdvertisements = () => { throw new Error('registration threw'); };
    }
    device.homey.ble.find = async (uuid) => {
      assert.equal(uuid, PERIPHERAL_UUID);
      findCalls += 1;
      throw new Error('find unavailable');
    };
    device.homey.ble.discover = async (filter) => {
      assert.deepEqual(filter, []);
      discoverCalls += 1;
      return [advertisement];
    };
    device.updateFromConnection = async () => { activeReads += 1; };
    await device.onInit();

    await drain();
    assert.equal(findCalls, 1);
    assert.equal(discoverCalls, 1);
    assert.equal(activeReads, 1);
    assert.equal(subscriptions.length, 0);
    assert.deepEqual(unsubscriptions, []);
    assert.deepEqual(handled, [{ value: advertisement, source: 'poll' }]);
    assert.equal(device.advertisementSubscription, null);
    assert.equal(device.advertisementSubscriptionOperation, null);
    assert.equal(device.advertisementTimer.delay, 60_000);
    assert.ok(logs.some(([message]) => message.includes('find/discover fallback')));
  });
}

for (const storedUuid of [undefined, '', [SCAN_FILTER_UUID], SCAN_FILTER_UUID, 'AA:BB:CC:DD:EE:FF', 123]) {
  test(`resolves a peripheral via find/discover when the stored UUID is ${JSON.stringify(storedUuid)}`, async () => {
    const { device, store, subscriptions, advertisement } = createAdvertisementDevice();
    store.peripheralUuid = storedUuid;
    let discoverCalls = 0;
    device.homey.ble.find = async () => { throw new Error('find unavailable'); };
    device.homey.ble.discover = async (filter) => {
      assert.deepEqual(filter, []);
      discoverCalls += 1;
      return [advertisement];
    };
    await device.startAdvertisementSubscription();

    assert.equal(discoverCalls, 1);
    assert.equal(subscriptions[0].uuid, PERIPHERAL_UUID);
    assert.equal(store.peripheralUuid, PERIPHERAL_UUID);
    assert.equal(device.getData().id, 'AA:BB:CC:DD:EE:FF');
  });
}

for (const invalidUuid of [undefined, null, [], [SCAN_FILTER_UUID], SCAN_FILTER_UUID, '', 'aabbccddeefg', 'AA:BB:CC:DD:EE:FF']) {
  test(`does not register an invalid UUID returned by discovery: ${JSON.stringify(invalidUuid)}`, async () => {
    const { device, store, subscriptions, logs } = createAdvertisementDevice();
    delete store.peripheralUuid;
    device.findAdvertisement = async () => ({ uuid: invalidUuid });
    await device.startAdvertisementSubscription();
    device.startTimers();

    assert.equal(subscriptions.length, 0);
    assert.equal(device.advertisementSubscription, null);
    assert.equal(device.advertisementTimer.delay, 60_000);
    assert.ok(logs.some(([, error]) => error === 'Invalid BLE peripheral UUID'));
  });
}

test('concurrent and repeated initialization creates one subscription and one pair of timers', async () => {
  const { device, subscriptions, intervals } = createAdvertisementDevice();
  const subscription = deferred();
  const subscribe = device.homey.ble.subscribeToAdvertisements;
  device.homey.ble.subscribeToAdvertisements = async function delayedSubscribe(uuid, callback) {
    await subscribe.call(this, uuid, callback);
    await subscription.promise;
  };
  const first = device.onInit();
  const second = device.onInit();
  for (let i = 0; i < 5; i += 1) await flush();
  assert.equal(subscriptions.length, 1);
  assert.equal(device.advertisementSubscription, null);
  assert.equal(intervals.length, 2);
  assert.equal(device.advertisementTimer.delay, 60_000);

  subscription.resolve();
  await drain();
  await Promise.all([first, second]);
  await device.onInit();
  assert.equal(subscriptions.length, 1);
  assert.equal(device.advertisementTimer.delay, 600_000);
  assert.equal(intervals.filter((timer) => !timer.cleared).length, 2);
});

test('polling switches to the subscribed interval only after registration completes', async () => {
  const { device } = createAdvertisementDevice();
  const subscription = deferred();
  device.homey.ble.subscribeToAdvertisements = async () => subscription.promise;
  const start = device.startAdvertisementSubscription();
  device.startTimers();
  const fallbackTimer = device.advertisementTimer;
  assert.equal(fallbackTimer.delay, 60_000);
  subscription.resolve();
  await start;

  assert.equal(fallbackTimer.cleared, true);
  assert.equal(device.advertisementTimer.delay, 600_000);
});

test('failed registration releases its pending operation so a later attempt can succeed', async () => {
  const { device, subscriptions } = createAdvertisementDevice();
  const subscribe = device.homey.ble.subscribeToAdvertisements;
  device.homey.ble.subscribeToAdvertisements = async () => { throw new Error('registration rejected'); };
  await device.onInit();
  await drain();
  assert.equal(device.advertisementTimer.delay, 60_000);
  device.homey.ble.subscribeToAdvertisements = subscribe;
  await device.startAdvertisementSubscription();

  assert.equal(subscriptions.length, 1);
  assert.equal(device.advertisementTimer.delay, 600_000);
});

test('shutdown during peripheral lookup prevents registration and timer recreation', async () => {
  const { device, store, subscriptions, intervals, advertisement } = createAdvertisementDevice();
  delete store.peripheralUuid;
  const lookup = deferred();
  device.findAdvertisement = async () => lookup.promise;
  const init = device.onInit();
  for (let i = 0; i < 5; i += 1) await flush();
  await device.onUninit();
  lookup.resolve(advertisement);
  await init;

  assert.equal(subscriptions.length, 0);
  await drain();
  assert.ok(intervals.every((timer) => timer.cleared));
  assert.equal(device.advertisementSubscriptionOperation, null);
});

for (const cleanupFailure of ['rejected', 'throws', 'never settles']) {
  test(`shutdown clears subscription ownership and remains bounded when unsubscribe ${cleanupFailure}`, async () => {
    const { device, fireTimer, logs } = createAdvertisementDevice();
    const calls = [];
    device.homey.ble.unsubscribeFromAdvertisements = (uuid) => {
      calls.push(uuid);
      if (cleanupFailure === 'throws') throw new Error('unsubscribe threw');
      if (cleanupFailure === 'rejected') return Promise.reject(new Error('unsubscribe rejected'));
      return new Promise(() => undefined);
    };
    await device.onInit();
    await drain();
    assert.ok(device.advertisementSubscription);
    const shutdown = device.onUninit();
    assert.equal(device.advertisementSubscription, null);
    if (cleanupFailure === 'never settles') await fireTimer(5_000);
    await shutdown;
    await device.onDeleted();

    assert.deepEqual(calls, [PERIPHERAL_UUID]);
    assert.equal(device.advertisementTimer, null);
    assert.equal(device.connectionTimer, null);
    assert.ok(logs.some(([message]) => message.startsWith('BLE advertisement unsubscription ')));
  });
}

function frame(level = 56) {
  return {
    uuid: PERIPHERAL_UUID,
    address: 'AA:BB:CC:DD:EE:FF',
    rssi: -60,
    manufacturerData: Buffer.from([0x59, 0, 0x81, level, 0, 0, 90, 0, 1, 2, 3, 4, 5, 6]),
  };
}

function telemetryDevice() {
  const fixture = createAdvertisementDevice();
  const { device, store } = fixture;
  delete device.handleAdvertisement;
  delete device.updateFromConnection;
  delete device.setCapabilityValueIfChanged;
  const values = {};
  const writes = [];
  const flows = [];
  device.hasCapability = (key) => !['alarm_senso_anomaly', 'alarm_temperature_anomaly',
    'alarm_incline_anomaly', 'alarm_motion', 'measure_temperature'].includes(key);
  device.getCapabilityValue = (key) => values[key];
  device.setCapabilityValue = async (key, value) => {
    writes.push([key, value]);
    values[key] = value;
  };
  device.setStoreValue = async (key, value) => {
    writes.push([key, value]);
    store[key] = value;
  };
  device.homey.flow = { getDeviceTriggerCard: (id) => ({
    trigger: async (_, tokens) => { flows.push([id, tokens]); },
  }) };
  return { ...fixture, values, writes, flows };
}

test('two sensors and pairing share one unfiltered scan, skip overlapping ticks and ignore removal', async () => {
  const a = createAdvertisementDevice();
  const b = createAdvertisementDevice();
  const driver = new Senso4sDriver();
  driver.log = () => {};
  driver.homey = a.device.homey;
  const manager = driver.homey.ble;
  b.device.homey.ble = manager;
  b.store.address = '11:22:33:44:55:66';
  b.store.peripheralUuid = '112233445566';
  const scan = deferred();
  let calls = 0;
  let finds = 0;
  manager.find = async () => { finds += 1; throw new Error('not found'); };
  manager.discover = (filters) => {
    assert.deepEqual(filters, []);
    calls += 1;
    return scan.promise;
  };
  const pending = [a.device.updateFromAdvertisement(), b.device.updateFromAdvertisement(), driver.onPairListDevices()];
  await drain();
  for (let n = 0; n < 100; n += 1) await a.device.updateFromAdvertisement();
  assert.equal(finds, 2);
  assert.equal(calls, 1);
  assert.equal(bleWork(manager).stats().sharedScans, 2);
  await b.device.onDeleted();
  scan.resolve([null, { manufacturerData: 'bad payload format' }, frame(),
    { ...frame(), uuid: b.store.peripheralUuid, address: b.store.address }]);
  const [, , paired] = await Promise.all(pending);
  assert.equal(paired.length, 2);
  assert.equal(paired[0].data.id, a.store.address);
  assert.equal(a.handled.length, 1);
  assert.equal(b.handled.length, 0);
  assert.equal(bleWork(manager).stats().scanning, false);
});

test('failed scans back off, avoid immediate rescan and recover without a background retry timer', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { device, handled, timers } = createAdvertisementDevice();
  let count = 0;
  device.homey.ble.find = async () => ({ uuid: PERIPHERAL_UUID, address: '11:11:11:11:11:11' });
  device.homey.ble.discover = async () => {
    count += 1;
    if (count < 12) throw new Error('adapter down');
    return [frame()];
  };
  for (let n = 0; n < 11; n += 1) {
    await device.updateFromAdvertisement();
    await device.updateFromAdvertisement();
    assert.equal(count, n + 1);
    const { backoffMs } = bleWork(device.homey.ble).stats();
    assert.ok(backoffMs >= 2500 && backoffMs <= 80000);
    now += backoffMs;
  }
  await device.updateFromAdvertisement();
  assert.equal(handled.length, 1);
  assert.equal(bleWork(device.homey.ble).stats().backoffMs, 0);
  assert.equal(timers.length, 0);
});

test('late discovery stays owned past the read deadline, cannot start a stale connection or overwrite newer data', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { device, values, fireTimer } = telemetryDevice();
  const scan = deferred();
  device.homey.ble.find = async () => { throw new Error('missing'); };
  device.homey.ble.discover = () => scan.promise;
  const poll = device.updateFromAdvertisement();
  const active = device.updateFromConnection();
  await drain();
  now += 45000;
  await fireTimer(45000);
  await active;
  await device.updateFromConnection();
  assert.equal(bleWork(device.homey.ble).stats().scans, 1);
  await device.handleAdvertisement(frame(42), 'subscription');
  let connections = 0;
  scan.resolve([{ ...frame(70), connect: () => { connections += 1; } }]);
  await poll;
  await drain();
  assert.equal(values.measure_gas_level, 42);
  assert.equal(connections, 0);
  assert.equal(device.sdkRead, undefined);
});

test('identical frames refresh the deadline, preserve valid RSSI and avoid duplicate writes and Flows', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { device, writes, values, flows, fireTimer, timers } = telemetryDevice();
  await device.handleAdvertisement(frame(), 'subscription');
  const firstWrites = writes.length;
  now += 10000;
  for (const rssi of [undefined, NaN, 127, 0, -101, Infinity]) {
    await device.handleAdvertisement({ ...frame(), rssi }, 'subscription');
  }
  assert.equal(device.lastDecodedAdvertisementAt, now);
  assert.equal(writes.length, firstWrites);
  assert.equal(values.measure_rssi, -60);
  now += 890000;
  await fireTimer(900000);
  assert.equal(values.alarm_connectivity, false);
  now += 10000;
  await fireTimer(10000);
  assert.equal(values.alarm_connectivity, true);
  assert.equal(values.measure_gas_level, 56);
  await device.handleAdvertisement({ ...frame(12), timestamp: now - 950000 }, 'poll');
  assert.equal(values.measure_gas_level, 56);
  await device.handleAdvertisement(frame(55), 'subscription');
  assert.equal(values.alarm_connectivity, false);
  assert.equal(flows.filter(([id]) => id === 'gas_level_changed').length, 1);
  await device.onDeleted();
  assert.ok(timers.every((timer) => timer.cleared));
});

test('malformed telemetry and a bare connection never establish freshness', async () => {
  const { device, values } = telemetryDevice();
  for (const manufacturerData of [null, Buffer.alloc(3), '123456789012345', Buffer.alloc(12)]) {
    await device.handleAdvertisement({ ...frame(), localName: 1, serviceUuids: [null], manufacturerData }, 'poll');
  }
  assert.equal(device.lastCommunicationAt, 0);
  const peripheral = { read: async () => Buffer.alloc(0), getService: async () => { throw new Error('disconnected'); },
    disconnect: async () => {} };
  await device.updateFromConnection({ ...frame(), connect: async () => peripheral });
  assert.equal(values.alarm_connectivity, true);
  assert.equal(values.meter_update_method, undefined);
  assert.equal(values.measure_rssi, undefined);
});

test('a stuck connection occupies only one setup slot, bounds concurrency and cancels queued devices', async () => {
  const manager = {};
  const work = bleWork(manager);
  const devices = Array.from({ length: 10 }, () => createDevice().device);
  const connections = devices.map(() => deferred());
  const starts = [];
  const updates = devices.map((device, i) => {
    device.homey.ble = manager;
    return device.updateFromConnection({ uuid: String(i), connect: () => {
      starts.push(i);
      return connections[i].promise;
    } });
  });
  assert.deepEqual(starts, [0, 1]);
  assert.equal(work.stats().queued, 8);
  await devices[2].onDeleted();
  assert.equal(work.stats().queued, 7);
  for (let i = 1; i < devices.length; i += 1) {
    if (i === 2) continue;
    connections[i].reject(new Error('adapter unavailable'));
    await drain();
    assert.ok(work.stats().connecting <= 2);
  }
  assert.deepEqual(starts, [0, 1, 3, 4, 5, 6, 7, 8, 9]);
  await devices[0].onUninit();
  await Promise.all(updates);
  assert.equal(work.stats().owned, 1);
  assert.equal(work.stats().queued, 0);
  let disconnected = 0;
  connections[0].resolve({ disconnect: async () => { disconnected += 1; } });
  await drain();
  assert.equal(disconnected, 1);
  assert.equal(work.stats().owned, 0);
});

test('session ownership spans delayed disconnect across device instances, then permits recovery', async () => {
  const a = telemetryDevice();
  const b = telemetryDevice();
  b.device.homey.ble = a.device.homey.ble;
  const disconnect = deferred();
  let calls = 0;
  const advertisement = { ...frame(), connect: async () => {
    calls += 1;
    return { read: async () => Buffer.from([50]), disconnect: () => disconnect.promise };
  } };
  const first = a.device.updateFromConnection(advertisement);
  await drain();
  await a.fireTimer(5000);
  await first;
  assert.equal(a.values.measure_gas_level, 50);
  await b.device.updateFromConnection(advertisement);
  assert.equal(calls, 1);
  disconnect.resolve();
  await drain();
  await b.device.updateFromConnection(advertisement);
  assert.equal(calls, 2);
  assert.equal(bleWork(a.device.homey.ble).stats().owned, 0);
});

test('disconnect during service discovery stops before characteristic lookup', async () => {
  const { device } = telemetryDevice();
  const service = deferred();
  let disconnects = 0;
  let lookups = 0;
  const peripheral = {
    isConnected: true, read: async () => Buffer.alloc(0), getService: () => service.promise,
    disconnect: async () => { disconnects += 1; },
  };
  const update = device.updateFromConnection({ ...frame(), connect: async () => peripheral });
  await drain();
  peripheral.isConnected = false;
  service.resolve({ getCharacteristic: () => { lookups += 1; } });
  await update;
  assert.equal(lookups, 0);
  assert.equal(disconnects, 1);
});

for (const stage of ['subscribe', 'write']) {
  test(`late history ${stage} cannot race cleanup, replay a write or publish stale history`, async () => {
    const { device, values, fireTimer, timers } = telemetryDevice();
    const delayed = deferred();
    const events = [];
    let callback;
    const characteristic = {
      subscribeToNotifications(cb) {
        callback = cb;
        events.push('subscribe');
        return stage === 'subscribe' ? delayed.promise : Promise.resolve();
      },
      write(request) {
        assert.deepEqual(request, Buffer.from([0, 0]));
        events.push('write');
        return delayed.promise;
      },
      unsubscribeFromNotifications: async () => { events.push('unsubscribe'); },
    };
    let reads = 0;
    const peripheral = {
      read: async () => [Buffer.alloc(0), Buffer.from([40]), Buffer.from([0xe9, 7, 1, 1, 1, 0, 0])][reads++],
      getService: async () => ({ getCharacteristic: async () => characteristic }),
      disconnect: async () => { events.push('disconnect'); },
    };
    const update = device.updateFromConnection({ ...frame(), connect: async () => peripheral });
    await drain();
    await fireTimer(5000);
    await drain();
    assert.ok(!events.includes('unsubscribe'));
    await fireTimer(45000);
    await update;
    assert.ok(device.sdkRead);
    callback(Buffer.from([100, 0, 1, 0]));
    if (stage === 'write') delayed.reject(new Error('disconnected during write'));
    else delayed.resolve();
    await drain();
    assert.deepEqual(events, stage === 'write'
      ? ['subscribe', 'write', 'disconnect', 'unsubscribe'] : ['subscribe', 'disconnect', 'unsubscribe']);
    assert.equal(values.measure_gas_remaining, 4.4);
    assert.equal(bleWork(device.homey.ble).stats().owned, 0);
    await device.onDeleted();
    assert.ok(timers.every((timer) => timer.cleared));
  });
}

test('Plus temperature cannot publish after shutdown, prior level remains usable', async () => {
  const { device, values, store, writes } = telemetryDevice();
  store.isPlusModel = true;
  device.hasCapability = () => true;
  const temperature = deferred();
  const results = [Buffer.alloc(0), Buffer.from([60]), temperature.promise];
  const peripheral = { read: async () => results.shift(), disconnect: async () => {} };
  const update = device.updateFromConnection({ ...frame(), connect: async () => peripheral });
  await drain();
  assert.equal(values.measure_gas_level, 60);
  assert.equal(results.length, 0);
  await device.onUninit();
  const count = writes.length;
  temperature.resolve(Buffer.from([125]));
  await update;
  await drain();
  assert.equal(writes.length, count);
  assert.equal(values.measure_temperature, undefined);
});

test('startup reuses one lookup and a live subscription suppresses the watchdog poll', async () => {
  const { device, values, intervals, timers } = telemetryDevice();
  let finds = 0;
  let connects = 0;
  device.homey.ble.find = async () => {
    finds += 1;
    return { ...frame(), connect: async () => {
      connects += 1;
      throw new Error('SDK timeout');
    } };
  };
  await device.onInit();
  await drain();
  assert.equal(values.alarm_connectivity, false);
  device.advertisementTimer.callback();
  await drain();
  assert.equal(finds, 1);
  assert.equal(connects, 1);
  await device.onUninit();
  assert.ok(intervals.every((timer) => timer.cleared));
  assert.ok(timers.every((timer) => timer.cleared));
});

test('fresh communication wins a race against a slow stale alarm write', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { device, values, fireTimer } = telemetryDevice();
  await device.handleAdvertisement(frame(), 'subscription');
  const delayed = deferred();
  const original = device.setCapabilityValue;
  device.setCapabilityValue = async (key, value) => {
    if (key === 'alarm_connectivity' && value) await delayed.promise;
    await original(key, value);
  };
  now += 900000;
  await fireTimer(900000);
  await device.handleAdvertisement(frame(), 'subscription');
  delayed.resolve();
  await drain();
  assert.equal(values.alarm_connectivity, false);
});

test('missing level notification still allows temperature and avoids rewriting unchanged configuration', async () => {
  const { device, store, values, fireTimer } = telemetryDevice();
  store.isPlusModel = true;
  device.hasCapability = () => true;
  device.getSetting = () => 11;
  let settingsWrites = 0;
  device.setSettings = async () => { settingsWrites += 1; };
  const reads = [Buffer.from([0, 0, 76, 4, 1]), Buffer.alloc(0), Buffer.from([122]), Buffer.alloc(0)];
  const peripheral = {
    read: async () => reads.shift(),
    getService: async () => ({ getCharacteristic: async () => ({
      subscribeToNotifications: async () => {}, unsubscribeFromNotifications: async () => {},
    }) }),
    disconnect: async () => {},
  };
  const update = device.updateFromConnection({ ...frame(), connect: async () => peripheral });
  await drain();
  await fireTimer(5000);
  await update;
  assert.equal(settingsWrites, 0);
  assert.equal(values.measure_temperature, 22);
  assert.equal(values.meter_update_method, 'Active read');
  assert.equal(values.alarm_connectivity, false);
  assert.equal(values.measure_gas_level, undefined);
});

test('bounded advertisement backlog processes the newest pending snapshot once', async () => {
  const { device, values, flows } = telemetryDevice();
  const delayed = deferred();
  const original = device.setCapabilityValue;
  device.setCapabilityValue = async (key, value) => {
    if (key === 'measure_battery') await delayed.promise;
    await original(key, value);
  };
  const first = device.handleAdvertisement(frame(60), 'subscription');
  await drain();
  for (let n = 0; n < 100; n += 1) await device.handleAdvertisement(frame(55), 'subscription');
  await device.handleAdvertisement(frame(51), 'subscription');
  delayed.resolve();
  await first;
  assert.equal(values.measure_gas_level, 51);
  assert.equal(flows.length, 1);
  assert.equal(device.pendingAdvertisement, undefined);
  assert.equal(device.draining, false);
});

for (const expired of [false, true]) {
  test(`pending advertisement retains companion data and only yields to a published GATT level (expired ${expired})`, async () => {
    const { device, values, flows, fireTimer } = telemetryDevice();
    const gate = deferred();
    const original = device.setCapabilityValue;
    device.setCapabilityValue = async (key, value) => {
      if (key === 'measure_battery') await gate.promise;
      await original(key, value);
    };
    const initial = device.handleAdvertisement(frame(60), 'subscription');
    await drain();
    const pending = frame(50);
    pending.rssi = -73;
    pending.manufacturerData[6] = 45;
    pending.manufacturerData[2] = 0x82;
    await device.handleAdvertisement(pending, 'subscription');
    const peripheral = { read: async () => Buffer.from([70]), disconnect: async () => {} };
    const active = device.updateFromConnection({ ...frame(), connect: async () => peripheral });
    await drain();
    if (expired) {
      await fireTimer(45000);
      await active;
    }
    gate.resolve();
    await Promise.all([initial, active]);
    const expected = expired ? 50 : 70;
    assert.equal(values.measure_gas_level, expected);
    assert.equal(values.measure_battery, 45);
    assert.equal(values.measure_rssi, -73);
    assert.equal(device.getStore().usageMode, 'Camping');
    assert.equal(values.meter_update_method, expired ? 'Advertisements' : 'Active read');
    assert.deepEqual(flows.map(([, tokens]) => tokens.gas_level), [expected]);
  });
}

test('addressless short frames retain the original pairing data ID and stored UUID', async () => {
  const driver = new Senso4sDriver();
  driver.log = () => {};
  const ad = { ...frame(), address: undefined, manufacturerData: frame().manufacturerData.subarray(0, 13) };
  driver.homey = { ble: { discover: async () => [ad] } };
  const [paired] = await driver.onPairListDevices();
  assert.equal(paired.data.id, '00:00:00:00:00:00');
  assert.equal(paired.store.peripheralUuid, PERIPHERAL_UUID);
});

for (const delayed of [false, true]) {
  test(`recovered UUID replaces old subscription exactly once (pending registration ${delayed})`, async () => {
    const { device, subscriptions, unsubscriptions, handled, store } = createAdvertisementDevice();
    const next = { ...frame(), uuid: '0123456789ab' };
    const register = device.homey.ble.subscribeToAdvertisements;
    const gate = deferred();
    device.homey.ble.subscribeToAdvertisements = async function subscribe(uuid, cb) {
      await register.call(this, uuid, cb);
      if (delayed && uuid === PERIPHERAL_UUID) await gate.promise;
    };
    const starting = device.startAdvertisementSubscription();
    await drain();
    device.homey.ble.find = async () => { throw new Error('missing'); };
    device.homey.ble.discover = async () => [next];
    await device.findAdvertisement();
    gate.resolve();
    await starting;
    await drain();
    assert.equal(store.peripheralUuid, next.uuid);
    assert.deepEqual(subscriptions.map((sub) => sub.uuid), [PERIPHERAL_UUID, next.uuid]);
    assert.deepEqual(unsubscriptions, [PERIPHERAL_UUID]);
    await subscriptions[0].callback(frame());
    await subscriptions[1].callback(next);
    assert.deepEqual(handled, [{ value: next, source: 'subscription' }]);
    await device.onDeleted();
    assert.deepEqual(unsubscriptions, [PERIPHERAL_UUID, next.uuid]);
  });
}

test('reserved level cannot clear a stale alarm, even when archived history is readable', async () => {
  const { device, values, fireTimer } = telemetryDevice();
  const reads = [Buffer.alloc(0), Buffer.from([0x80]), Buffer.from([0xe9, 7, 1, 1, 1, 0, 0])];
  let notify;
  const peripheral = {
    read: async () => reads.shift(),
    getService: async () => ({ getCharacteristic: async () => ({
      subscribeToNotifications: async (cb) => { notify = cb; },
      write: async () => notify(Buffer.from([100, 0, 1, 0])),
      unsubscribeFromNotifications: async () => {},
    }) }),
    disconnect: async () => {},
  };
  const update = device.updateFromConnection({ ...frame(), connect: async () => peripheral });
  await drain();
  await fireTimer(1000);
  await update;
  assert.equal(values.measure_gas_remaining, 1);
  assert.equal(values.alarm_connectivity, true);
  assert.equal(device.lastCommunicationAt, 0);
});

test('failed stale registration before discovery does not prevent subscribing to the recovered UUID', async () => {
  const { device, subscriptions, store } = createAdvertisementDevice();
  const next = { ...frame(), uuid: '0123456789ab' };
  const discover = deferred();
  const register = device.homey.ble.subscribeToAdvertisements;
  device.homey.ble.subscribeToAdvertisements = async function subscribe(uuid, cb) {
    if (uuid === PERIPHERAL_UUID) throw new Error('unknown peripheral');
    await register.call(this, uuid, cb);
  };
  device.homey.ble.find = async () => { throw new Error('not found'); };
  device.homey.ble.discover = () => discover.promise;
  await device.onInit();
  await drain();
  assert.equal(device.advertisementSubscriptionOperation, null);
  discover.resolve([next]);
  await drain();
  assert.equal(store.peripheralUuid, next.uuid);
  assert.deepEqual(subscriptions.map((sub) => sub.uuid), [next.uuid]);
  assert.equal(device.advertisementTimer.delay, 600000);
  await device.onUninit();
});

test('a second UUID change while replacing a registration converges on the latest identity', async () => {
  const { device, subscriptions, unsubscriptions } = createAdvertisementDevice();
  const gate = deferred();
  const register = device.homey.ble.subscribeToAdvertisements;
  const second = '0123456789ab';
  const third = 'fedcba987654';
  const results = [second, third];
  device.homey.ble.subscribeToAdvertisements = async function subscribe(uuid, cb) {
    await register.call(this, uuid, cb);
    if (uuid === second) await gate.promise;
  };
  device.homey.ble.find = async () => { throw new Error('missing'); };
  device.homey.ble.discover = async () => [{ ...frame(), uuid: results.shift() }];
  await device.startAdvertisementSubscription();
  await device.findAdvertisement();
  await drain();
  await device.findAdvertisement();
  gate.resolve();
  await drain();
  assert.deepEqual(subscriptions.map((sub) => sub.uuid), [PERIPHERAL_UUID, second, third]);
  assert.deepEqual(unsubscriptions, [PERIPHERAL_UUID, second]);
  assert.equal(device.advertisementSubscription.uuid, third);
  await device.onDeleted();
  assert.deepEqual(unsubscriptions, [PERIPHERAL_UUID, second, third]);
});

test('returning to the original UUID waits for the real unsubscribe and rejects obsolete callbacks', async () => {
  const { device, fireTimer, subscriptions, handled } = createAdvertisementDevice();
  const removal = deferred();
  const results = ['0123456789ab', PERIPHERAL_UUID];
  device.homey.ble.unsubscribeFromAdvertisements = () => removal.promise;
  device.homey.ble.find = async () => { throw new Error('not found'); };
  device.homey.ble.discover = async () => [{ ...frame(), uuid: results.shift() }];
  await device.startAdvertisementSubscription();
  await device.findAdvertisement();
  await drain();
  await device.findAdvertisement();
  await fireTimer(5000);
  await drain();
  assert.equal(subscriptions.length, 1);
  assert.equal(device.advertisementSubscription, null);
  removal.resolve();
  await drain();
  assert.deepEqual(subscriptions.map((sub) => sub.uuid), [PERIPHERAL_UUID, PERIPHERAL_UUID]);
  await subscriptions[0].callback(frame(30));
  await subscriptions[1].callback(frame(40));
  assert.deepEqual(handled.map(({ value }) => value.manufacturerData[3]), [40]);
  await device.onDeleted();
});

test('deleting a replacement device cancels its wait for an earlier registration', async () => {
  const first = createAdvertisementDevice();
  const next = createAdvertisementDevice();
  next.device.homey.ble = first.device.homey.ble;
  await first.device.startAdvertisementSubscription();
  const waiting = next.device.startAdvertisementSubscription();
  await drain();
  await next.device.onDeleted();
  await waiting;
  await first.device.onDeleted();
  assert.equal(first.subscriptions.length, 1);
  assert.equal(first.unsubscriptions.length, 1);
  assert.equal(bleWork(first.device.homey.ble).subscriptions.size, 0);
});

test('in-place SDK advertisement changes cannot mix snapshots or undo the newest level', async () => {
  const { device, values } = telemetryDevice();
  const mutable = frame(40);
  const first = device.handleAdvertisement(mutable, 'subscription');
  mutable.manufacturerData[3] = 60;
  mutable.rssi = -71;
  await device.handleAdvertisement(mutable, 'subscription');
  mutable.manufacturerData[3] = 80;
  mutable.rssi = -81;
  await first;
  assert.equal(values.measure_gas_level, 60);
  assert.equal(values.measure_rssi, -71);
});

test('changing the interval immediately re-evaluates the same sample without refreshing it', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { device, values, timers, intervals, fireTimer } = telemetryDevice();
  const change = (minutes) => device.onSettings({
    newSettings: { connection_interval_minutes: minutes }, changedKeys: ['connection_interval_minutes'],
  });
  await change(5);
  await device.handleAdvertisement(frame(), 'subscription');
  const received = now;
  now += 300000;
  await fireTimer(300000);
  await drain();
  assert.equal(values.alarm_connectivity, true);
  now += 60000;
  await change(15);
  assert.equal(values.alarm_connectivity, false);
  assert.equal(device.lastCommunicationAt, received);
  assert.deepEqual(timers.filter((entry) => !entry.cleared).map((entry) => entry.delay), [540000]);
  await change(5);
  await drain();
  assert.equal(values.alarm_connectivity, true);
  assert.equal(intervals.filter((entry) => !entry.cleared).length, 2);
  assert.ok(timers.every((entry) => entry.cleared));
  await device.onDeleted();
});

test('a newer GATT level retains Plus header warnings and triggers each alarm once', async () => {
  const { device, values, store, flows } = telemetryDevice();
  device.hasCapability = () => true;
  const gate = deferred();
  const original = device.setCapabilityValue;
  device.setCapabilityValue = async (key, value) => {
    if (key === 'measure_battery') await gate.promise;
    await original(key, value);
  };
  const initial = frame(60);
  initial.manufacturerData[2] = 0x01;
  const publishing = device.handleAdvertisement(initial, 'subscription');
  await drain();
  const incline = frame(50);
  incline.manufacturerData[2] = 0x21;
  await device.handleAdvertisement(incline, 'subscription');
  const results = [Buffer.alloc(0), Buffer.from([70]), Buffer.from([120]), Buffer.alloc(0)];
  const peripheral = { read: async () => results.shift(), disconnect: async () => {} };
  const active = device.updateFromConnection({ ...frame(), connect: async () => peripheral });
  await drain();
  gate.resolve();
  await Promise.all([publishing, active]);
  assert.equal(values.measure_gas_level, 70);
  assert.equal(values.alarm_incline_anomaly, true);
  assert.equal(values.alarm_senso_anomaly, true);
  assert.deepEqual(store.anomalies, ['Incline']);
  assert.equal(flows.filter(([id]) => id === 'incline_anomaly').length, 1);
  assert.equal(flows.filter(([id]) => id === 'senso_anomaly').length, 1);
});

test('a slow delta write cannot start more writes or Flows after the active deadline', async () => {
  const { device, values, store, flows, fireTimer } = telemetryDevice();
  await device.handleAdvertisement(frame(60), 'subscription');
  const gate = deferred();
  const original = device.setCapabilityValue;
  const started = [];
  device.setCapabilityValue = async (key, value) => {
    started.push(key);
    if (key === 'measure_gas_level_delta') await gate.promise;
    await original(key, value);
  };
  const peripheral = { read: async () => Buffer.from([70]), disconnect: async () => {} };
  const active = device.updateFromConnection({ ...frame(), connect: async () => peripheral });
  await drain();
  assert.equal(started.at(-1), 'measure_gas_level_delta');
  await fireTimer(45000);
  await active;
  const count = started.length;
  gate.resolve();
  await drain();
  assert.equal(started.length, count);
  assert.equal(values.measure_gas_level, 60);
  assert.equal(store.lastGasLevelPercent, 60);
  assert.equal(flows.length, 0);
  assert.equal(bleWork(device.homey.ble).stats().owned, 0);
});

test('a received notification publishes before stalled cleanup without releasing the session', async () => {
  const { device, values, fireTimer } = telemetryDevice();
  const cleanup = deferred();
  let reads = 0;
  let disconnects = 0;
  let unsubscriptions = 0;
  const peripheral = {
    read: async () => { reads += 1; return Buffer.alloc(0); },
    getService: async () => ({ getCharacteristic: async () => ({
      subscribeToNotifications: async (cb) => cb(Buffer.from([67])),
      unsubscribeFromNotifications: async () => { unsubscriptions += 1; await cleanup.promise; },
    }) }),
    disconnect: async () => { disconnects += 1; },
  };
  const update = device.updateFromConnection({ ...frame(), connect: async () => peripheral });
  await drain();
  assert.equal(unsubscriptions, 1);
  assert.equal(values.measure_gas_level, 67);
  assert.equal(values.alarm_connectivity, false);
  assert.ok(device.lastCommunicationAt > 0);
  assert.equal(reads, 2);
  await fireTimer(45000);
  await update;
  assert.equal(disconnects, 1);
  assert.equal(values.alarm_connectivity, false);
  assert.equal(bleWork(device.homey.ble).stats().owned, 1);
  cleanup.resolve();
  await drain();
  assert.equal(bleWork(device.homey.ble).stats().owned, 0);
  assert.equal(reads, 2);
});

test('fresh communication clears an expired alarm while battery publication remains stalled', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { device, values, fireTimer } = telemetryDevice();
  const gate = deferred();
  const original = device.setCapabilityValue;
  device.setCapabilityValue = async (key, value) => {
    if (key === 'measure_battery') await gate.promise;
    await original(key, value);
  };
  const first = device.handleAdvertisement(frame(60), 'subscription');
  await drain();
  now += 900001;
  await fireTimer(900000);
  await drain();
  assert.equal(values.alarm_connectivity, true);
  await device.handleAdvertisement(frame(60), 'subscription');
  await drain();
  assert.equal(values.alarm_connectivity, false);
  assert.equal(values.measure_battery, undefined);
  gate.resolve();
  await first;
  assert.equal(values.measure_battery, 90);
});

test('delayed Flow acknowledgment across the deadline cannot replay a gas-level change', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { device, values, store, fireTimer } = telemetryDevice();
  await device.handleAdvertisement(frame(60), 'subscription');
  const acknowledgment = deferred();
  const events = [];
  device.homey.flow.getDeviceTriggerCard = (id) => ({
    trigger: async (_, tokens) => {
      events.push([id, tokens.gas_level]);
      await acknowledgment.promise;
    },
  });
  now += 60000;
  const peripheral = { read: async () => Buffer.from([70]), disconnect: async () => {} };
  const update = device.updateFromConnection({ ...frame(), connect: async () => peripheral });
  await drain();
  assert.deepEqual(events, [['gas_level_changed', 70]]);
  assert.equal(store.lastGasLevelPercent, 70);
  assert.equal(store.lastGasLevelAt, now);
  now += 45000;
  await fireTimer(45000);
  await update;
  acknowledgment.resolve();
  await drain();
  await device.handleAdvertisement(frame(70), 'subscription');
  assert.equal(values.measure_gas_level, 70);
  assert.deepEqual(events, [['gas_level_changed', 70]]);
});

test('fallback polling continues refreshing connectivity during a slow Homey publication', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { device, values, fireTimer } = telemetryDevice();
  const gate = deferred();
  const original = device.setCapabilityValue;
  device.setCapabilityValue = async (key, value) => {
    if (key === 'measure_battery') await gate.promise;
    await original(key, value);
  };
  let finds = 0;
  device.homey.ble.find = async () => { finds += 1; return frame(50); };
  device.homey.hasFeature = () => false;
  const first = device.updateFromAdvertisement();
  await drain();
  for (let i = 0; i < 15; i += 1) {
    now += 60000;
    await device.updateFromAdvertisement();
  }
  await fireTimer(900000);
  await drain();
  assert.equal(finds, 16);
  assert.equal(values.alarm_connectivity, false);
  assert.equal(device.lastCommunicationAt, now);
  assert.equal(values.measure_battery, undefined);
  gate.resolve();
  await first;
  assert.equal(values.measure_battery, 90);
});

for (const fallback of [false, true]) {
  test(`legacy bare peripheral data ID supports lookup and cache recovery (scan ${fallback})`, async () => {
    const { device, store } = createAdvertisementDevice();
    delete store.peripheralUuid;
    delete store.address;
    device.getData = () => ({ id: PERIPHERAL_UUID });
    let calls = 0;
    device.homey.ble.find = async (uuid) => {
      calls += 1;
      assert.equal(uuid, PERIPHERAL_UUID);
      if (fallback) throw new Error('missing');
      return frame();
    };
    device.homey.ble.discover = async () => {
      assert.equal(fallback, true);
      return [frame()];
    };
    await device.findAdvertisement();
    assert.equal(calls, 1);
    assert.equal(store.peripheralUuid, PERIPHERAL_UUID);
    assert.equal(device.getData().id, PERIPHERAL_UUID);
  });
}

for (const delayed of ['measure_gas_level_delta', 'gas_level_changed', 'measure_gas_level', 'measure_gas_remaining']) {
  test(`older advertisement cannot undo a dispatched GATT level across a slow ${delayed}`, async () => {
    const { device, values, store, fireTimer } = telemetryDevice();
    const battery = deferred();
    const gate = deferred();
    const original = device.setCapabilityValue;
    let blocked = false;
    const events = [];
    device.setCapabilityValue = async (key, value) => {
      if (key === 'measure_battery') await battery.promise;
      if (key === delayed && (value === 70 || value === 10 || value === 7.7)) {
        blocked = true;
        await gate.promise;
      }
      await original(key, value);
    };
    device.homey.flow.getDeviceTriggerCard = (id) => ({
      trigger: async (_, tokens) => {
        events.push(tokens.gas_level);
        if (id === delayed) {
          blocked = true;
          await gate.promise;
        }
      },
    });
    const first = device.handleAdvertisement(frame(60), 'subscription');
    await drain();
    const pending = frame(50);
    pending.manufacturerData[6] = 45;
    await device.handleAdvertisement(pending, 'subscription');
    const peripheral = { read: async () => Buffer.from([70]), disconnect: async () => {} };
    const active = device.updateFromConnection({ ...frame(), connect: async () => peripheral });
    await drain();
    battery.resolve();
    await drain();
    assert.equal(blocked, true);
    await fireTimer(45000);
    await active;
    gate.resolve();
    await first;
    const expected = delayed === 'measure_gas_level_delta' ? 50 : 70;
    assert.equal(values.measure_gas_level, expected);
    assert.equal(store.lastGasLevelPercent, expected);
    assert.deepEqual(events, [expected]);
    assert.equal(values.measure_battery, 45);
  });
}

test('failed capability write cannot let a delayed baseline overwrite the next reading', async () => {
  const { device, values, store, flows } = telemetryDevice();
  await device.handleAdvertisement(frame(60), 'subscription');
  const gate = deferred();
  const original = device.setCapabilityValue;
  const persist = device.setStoreValue;
  device.setCapabilityValue = async (key, value) => {
    if (key === 'measure_gas_level' && value === 70) throw new Error('slow hub');
    await original(key, value);
  };
  device.setStoreValue = async (key, value) => {
    if (key === 'lastGasLevelPercent' && value === 70) await gate.promise;
    await persist(key, value);
  };
  const failed = device.handleAdvertisement(frame(70), 'subscription');
  await drain();
  const next = device.handleAdvertisement(frame(80), 'subscription');
  await drain();
  assert.equal(values.measure_gas_level, 60);
  gate.resolve();
  await Promise.all([failed, next]);
  assert.equal(store.lastGasLevelPercent, 80);
  assert.equal(values.measure_gas_level, 80);
  assert.deepEqual(flows.map(([, tokens]) => tokens.previous_gas_level), [60, 70]);
});

for (const delayed of ['gas_level_changed', 'measure_gas_remaining', 'alarm_tank_empty', 'shutdown']) {
  test(`low gas persists across delayed ${delayed} with one alarm Flow unless removed`, async () => {
    const { device, values, store, fireTimer } = telemetryDevice();
    await device.handleAdvertisement(frame(60), 'subscription');
    const gate = deferred();
    const events = [];
    const original = device.setCapabilityValue;
    let blocked = false;
    device.setCapabilityValue = async (key, value) => {
      if (key === delayed || (delayed === 'shutdown' && key === 'alarm_tank_empty')) {
        blocked = true;
        await gate.promise;
      }
      await original(key, value);
    };
    device.homey.flow.getDeviceTriggerCard = (id) => ({
      trigger: async () => {
        events.push(id);
        if (id === delayed) {
          blocked = true;
          await gate.promise;
        }
      },
    });
    const peripheral = { read: async () => Buffer.from([5]), disconnect: async () => {} };
    const active = device.updateFromConnection({ ...frame(), connect: async () => peripheral });
    await drain();
    assert.equal(blocked, true);
    await fireTimer(45000);
    await active;
    if (delayed === 'shutdown') await device.onDeleted();
    gate.resolve();
    await drain();
    assert.equal(values.measure_gas_level, 5);
    assert.equal(store.lastGasLevelPercent, 5);
    assert.equal(values.measure_gas_remaining, 0.55);
    assert.equal(values.alarm_tank_empty, true);
    await device.handleAdvertisement(frame(5), 'subscription');
    assert.equal(events.filter((id) => id === 'tank_empty').length, delayed === 'shutdown' ? 0 : 1);
    assert.equal(events.filter((id) => id === 'gas_level_changed').length, 1);
  });
}

test('an empty-battery advertisement retains its battery reading alongside a newer GATT level', async () => {
  const { device, values, writes } = telemetryDevice();
  const gate = deferred();
  const original = device.setCapabilityValue;
  device.setCapabilityValue = async (key, value) => {
    if (key === 'measure_battery') await gate.promise;
    await original(key, value);
  };
  const initial = frame(60);
  initial.manufacturerData[6] = 45;
  const first = device.handleAdvertisement(initial, 'subscription');
  await drain();
  await device.handleAdvertisement(frame(0xfe), 'subscription');
  const peripheral = { read: async () => Buffer.from([70]), disconnect: async () => {} };
  const active = device.updateFromConnection({ ...frame(), connect: async () => peripheral });
  await drain();
  gate.resolve();
  await Promise.all([first, active]);
  assert.equal(values.measure_gas_level, 70);
  assert.equal(values.alarm_device_error, false);
  assert.equal(values.measure_battery, 0);
  assert.deepEqual(writes.filter(([key]) => key === 'measure_battery').map(([, value]) => value), [45, 0]);
});
