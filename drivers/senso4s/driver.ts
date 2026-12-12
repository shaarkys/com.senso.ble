import Homey from 'homey';
import { bleWork } from '../../lib/ble';
import {
  DEFAULT_CONNECTION_INTERVAL_MINUTES,
  DEFAULT_GAS_CAPACITY_KG,
  DEFAULT_LOW_LEVEL_THRESHOLD,
  parseAdvertisement,
  USAGE_MODE_NAMES,
} from '../../lib/senso4s';

module.exports = class Senso4sDriver extends Homey.Driver {

  async onInit() {
    this.log('Senso4s driver has been initialized');
  }

  async onPairListDevices() {
    this.log('Scanning for Senso4s BLE devices');
    const advertisements = await bleWork(this.homey.ble).discover(this.homey.ble, true);
    this.log(`BLE scan returned ${advertisements.length} advertisement(s)`);

    const devices = new Map<string, {
      name: string;
      data: { id: string };
      settings: {
        connection_interval_minutes: number;
        gas_capacity_kg: number;
        low_level_threshold: number;
      };
      store: {
        peripheralUuid: string;
        address: string;
        manufacturerId: number;
        macAddress: string;
        isPlusModel: boolean;
        usageMode: string;
      };
      rssi: number;
    }>();

    for (const advertisement of advertisements) {
      const parsed = parseAdvertisement(advertisement);
      if (!parsed || typeof advertisement.uuid !== 'string' || !advertisement.uuid
        || (advertisement.address && typeof advertisement.address !== 'string')) continue;

      // Preserve the original pairing identity even for addressless legacy frames.
      const address = (advertisement.address || parsed.macAddress || advertisement.uuid).toUpperCase();
      const name = `Senso4s ${parsed.isPlusModel ? 'Plus' : 'Basic'} (${address})`;

      const device = {
        name,
        data: {
          id: address,
        },
        settings: {
          connection_interval_minutes: DEFAULT_CONNECTION_INTERVAL_MINUTES,
          gas_capacity_kg: DEFAULT_GAS_CAPACITY_KG,
          low_level_threshold: DEFAULT_LOW_LEVEL_THRESHOLD,
        },
        store: {
          peripheralUuid: advertisement.uuid,
          address,
          manufacturerId: parsed.manufacturerId,
          macAddress: parsed.macAddress,
          isPlusModel: parsed.isPlusModel,
          usageMode: USAGE_MODE_NAMES[parsed.usageMode],
        },
        rssi: Number.isFinite(advertisement.rssi) ? advertisement.rssi : -Infinity,
      };

      const existing = devices.get(address);
      if (!existing || device.rssi > existing.rssi) {
        devices.set(address, device);
      }
    }

    return Array.from(devices.values()).map((device) => ({
      name: device.name,
      data: device.data,
      settings: device.settings,
      store: device.store,
    }));
  }

};
