const { LinnReceiver } = require('./receiverAccessory.js');

const PLUGIN_NAME = 'homebridge-linn-dsm';
const PLATFORM_NAME = 'LinnDSM';

module.exports = (api) => {
    api.registerPlatform(PLATFORM_NAME, LinnDSMPlatform);
};

// Each configured receiver is published as an external accessory: HomeKit
// shows only one television or receiver per bridge, so a receiver is paired on
// its own, with the bridge's setup code. External accessories are not cached by
// Homebridge, so they are created anew at every start.
class LinnDSMPlatform {
    constructor(log, config, api) {
        this.log = log;
        this.config = config || {};
        this.api = api;
        this.receivers = [];

        api.on('didFinishLaunching', () => this.publishReceivers());
        api.on('shutdown', () => this.receivers.forEach(receiver => receiver.stop()));
    }

    // Not used: external accessories are never restored from the cache
    configureAccessory() {}

    publishReceivers() {
        const receivers = Array.isArray(this.config.receivers) ? this.config.receivers : [];
        if (!receivers.length) {
            this.log.warn('No receivers configured');
            return;
        }

        const seen = new Set();
        const accessories = [];
        for (const receiver of receivers) {
            if (!receiver || !receiver.host) {
                this.log.warn('A receiver without a host is left out');
                continue;
            }
            const id = `${receiver.host}:${receiver.port || 23}`;
            if (seen.has(id)) {
                this.log.warn(`Receiver ${id} is configured more than once, used once`);
                continue;
            }
            seen.add(id);

            const config = { ...receiver, name: receiver.name || `Linn ${receiver.host}` };
            const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${id}`);
            const accessory = new this.api.platformAccessory(config.name, uuid, this.api.hap.Categories.AUDIO_RECEIVER);
            this.receivers.push(new LinnReceiver(this, accessory, config));
            accessories.push(accessory);
            this.log.info(`Publishing ${config.name} (${id}) as a receiver accessory`);
        }

        if (accessories.length) this.api.publishExternalAccessories(PLUGIN_NAME, accessories);
    }
}
