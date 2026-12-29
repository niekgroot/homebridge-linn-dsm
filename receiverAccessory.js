// A Linn DSM as a HomeKit receiver: power, input sources, and a speaker with
// volume and mute. HomeKit has no receiver service: a receiver is a television
// service in an accessory of the receiver category. The player reports every
// change over an open connection; get handlers answer from the last state, so
// the Home app never waits on the player.

const { LinnPlayer } = require('./Lpec.js');
const { storedFile, readStored, writeStored, learn, usableSources } = require('./StoredSettings.js');

// A player that cannot be reached is shown as it was for this long
// (noResponseAfter); then HomeKit shows No Response
const NO_RESPONSE_AFTER_S = 30;

class LinnReceiver {
    constructor(platform, accessory, config) {
        this.platform = platform;
        this.accessory = accessory;
        this.config = config;
        this.log = platform.log;
        this.Service = platform.api.hap.Service;
        this.Characteristic = platform.api.hap.Characteristic;
        this.label = config.name;

        // What HomeKit is shown
        this.state = { power: false, volume: 0, mute: false, input: 0 };
        this.inputs = new Map(); // identifier -> { systemName, name, service }
        const seconds = Number(config.noResponseAfter ?? NO_RESPONSE_AFTER_S);
        this.noResponseAfter = (seconds >= 0 && seconds <= 300 ? seconds : NO_RESPONSE_AFTER_S) * 1000;
        this.silentSince = undefined; // when the connection was lost
        this.noResponse = false; // shown in HomeKit as No Response

        this.storageFile = storedFile(platform.api.user.storagePath(), config);
        this.stored = readStored(this.storageFile);

        this.setUpServices();

        this.player = new LinnPlayer({
            host: config.host,
            port: config.port || undefined,
            timeout: (config.timeout || 5) * 1000,
            retryQuicklyFor: this.noResponseAfter,
            log: this.log
        });
        this.player.on('connected', () => this.onConnected());
        this.player.on('change', () => this.update());
        this.player.on('lost', error => this.onLost(error));
        this.player.start();
    }

    stop() {
        clearTimeout(this.noResponseTimer);
        this.player.close();
    }

    // --- Services ---

    setUpServices() {
        const C = this.Characteristic;

        this.accessory.getService(this.Service.AccessoryInformation)
            .setCharacteristic(C.Manufacturer, 'Linn')
            .setCharacteristic(C.Model, this.config.model || this.stored.model || 'DSM')
            .setCharacteristic(C.SerialNumber, this.stored.serial || this.config.host)
            .setCharacteristic(C.FirmwareRevision, this.stored.software || '0.0.0');

        this.tv = this.accessory.addService(this.Service.Television, this.config.name);
        this.tv.setCharacteristic(C.ConfiguredName, this.stored.name || this.config.name);
        this.tv.getCharacteristic(C.ConfiguredName)
            .onSet(value => this.store(stored => { stored.name = value; }));
        this.tv.setCharacteristic(C.SleepDiscoveryMode, C.SleepDiscoveryMode.ALWAYS_DISCOVERABLE);

        this.tv.getCharacteristic(C.Active)
            .onGet(() => this.responding(() => this.state.power ? C.Active.ACTIVE : C.Active.INACTIVE))
            .onSet(value => this.setPower(value === C.Active.ACTIVE));

        this.tv.getCharacteristic(C.ActiveIdentifier)
            .onGet(() => this.responding(() => this.state.input))
            .onSet(value => this.selectInput(value));

        // Required by HomeKit for a television service
        this.tv.getCharacteristic(C.RemoteKey)
            .onSet(value => this.log.debug(`${this.label}: remote key ${value} is not supported`));

        this.speaker = this.accessory.addService(this.Service.TelevisionSpeaker, `${this.config.name} Speaker`);
        this.speaker
            .setCharacteristic(C.Active, C.Active.ACTIVE)
            .setCharacteristic(C.VolumeControlType, C.VolumeControlType.ABSOLUTE);
        this.speaker.getCharacteristic(C.Mute)
            .onGet(() => this.responding(() => this.state.mute))
            .onSet(value => this.setMute(Boolean(value)));
        this.speaker.getCharacteristic(C.Volume)
            .onGet(() => this.responding(() => this.state.volume))
            .onSet(value => this.setVolume(value));
        // The volume buttons of the Remote in Control Center
        this.speaker.getCharacteristic(C.VolumeSelector)
            .onSet(value => this.volumeStep(value === C.VolumeSelector.INCREMENT));
        this.tv.addLinkedService(this.speaker);

        const inputs = this.configuredInputs();
        if (!inputs.length) this.log.warn(`${this.label}: no inputs configured; Test and configure in the plugin's settings adds them`);
        for (const input of inputs) this.addInput(input);
        // Without this, the Home app lists the inputs in no particular order
        this.tv.setCharacteristic(C.DisplayOrder,
            this.platform.api.hap.encode(1, [...this.inputs.keys()].map(uint32)).toString('base64'));
    }

    // The inputs from the configuration; a source given more than once is used once
    configuredInputs() {
        const inputs = [];
        for (const input of Array.isArray(this.config.inputs) ? this.config.inputs : []) {
            if (!input?.source) continue;
            if (inputs.some(other => other.systemName === input.source)) {
                this.log.warn(`${this.label}: input source "${input.source}" is configured more than once, used once`);
                continue;
            }
            inputs.push({ systemName: input.source, name: input.name || input.source });
        }
        return inputs;
    }

    addInput({ systemName, name }) {
        const C = this.Characteristic;
        const id = identifier(systemName);
        const stored = this.stored.inputs[systemName] || {};
        const visibility = stored.hidden ? C.CurrentVisibilityState.HIDDEN : C.CurrentVisibilityState.SHOWN;
        const service = this.accessory.addService(this.Service.InputSource, name, `input-${systemName}`);
        const input = { systemName, name, service };
        service
            .setCharacteristic(C.Identifier, id)
            .setCharacteristic(C.ConfiguredName, stored.name || name)
            .setCharacteristic(C.IsConfigured, C.IsConfigured.CONFIGURED)
            .setCharacteristic(C.InputSourceType, this.inputSourceType(systemName))
            .setCharacteristic(C.CurrentVisibilityState, visibility)
            .setCharacteristic(C.TargetVisibilityState, visibility);
        // The Home app also sets names that were not changed: those are not
        // kept, so a new name in the configuration is taken over
        service.getCharacteristic(C.ConfiguredName)
            .onSet(value => this.storeInput(systemName, { name: value === input.name ? undefined : value }));
        service.getCharacteristic(C.TargetVisibilityState)
            .onSet(value => {
                const hidden = value === C.TargetVisibilityState.HIDDEN;
                service.updateCharacteristic(C.CurrentVisibilityState,
                    hidden ? C.CurrentVisibilityState.HIDDEN : C.CurrentVisibilityState.SHOWN);
                this.storeInput(systemName, { hidden });
            });
        this.tv.addLinkedService(service);
        this.inputs.set(id, input);
    }

    inputSourceType(systemName) {
        const T = this.Characteristic.InputSourceType;
        if (/^HDMI/i.test(systemName)) return T.HDMI;
        if (/^USB/i.test(systemName)) return T.USB;
        if (/^Radio$/i.test(systemName)) return T.TUNER;
        if (/^Net Aux$/i.test(systemName)) return T.AIRPLAY;
        if (/^(Playlist|UPnP AV|Songcast|Spotify|Roon|Bluetooth)$/i.test(systemName)) return T.APPLICATION;
        return T.OTHER;
    }

    // --- State from the player ---

    onConnected() {
        const { model, sources } = this.player.state;
        if (!this.answered()) this.log.info(`${this.label}: connected to ${this.config.host}`);
        for (const { systemName } of this.inputs.values()) {
            if (!sources.some(source => source.systemName === systemName)) {
                this.log.warn(`${this.label}: the player has no source "${systemName}"; it has ` +
                    usableSources(sources).map(source => `"${source.systemName}"`).join(', '));
            }
        }
        this.shownSource = undefined;
        this.update();
        this.readInformation(model);
    }

    // The connection was lost, or an attempt to restore it failed: keep showing
    // the last state for a while, as most gaps are short
    onLost(error) {
        this.lostError = error;
        if (this.silentSince !== undefined) return;
        this.silentSince = Date.now();
        this.noResponseTimer = setTimeout(() => {
            this.noResponse = true;
            const seconds = Math.round(this.noResponseAfter / 1000);
            this.log.warn(`${this.label}: no connection to ${this.config.host}${seconds ? ` for ${seconds} seconds` : ''} ` +
                `(${this.lostError.message}); HomeKit shows No Response`);
            this.updateHomeKit();
        }, this.noResponseAfter);
    }

    // The connection is back: end a gap, and log it. Returns whether a gap ended.
    answered() {
        if (this.silentSince === undefined) return false;
        clearTimeout(this.noResponseTimer);
        const seconds = Math.round((Date.now() - this.silentSince) / 1000);
        this.log.info(`${this.label}: ${this.noResponse ? 'connected again' : 'connected'}, after ${seconds} seconds without a connection`);
        this.silentSince = undefined;
        this.noResponse = false;
        return true;
    }

    // A value for HomeKit, or No Response while the player cannot be reached
    responding(value) {
        if (this.noResponse) throw this.communicationFailure();
        return value();
    }

    communicationFailure() {
        const { HapStatusError, HAPStatus } = this.platform.api.hap;
        return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    update() {
        const { power, volume, mute, sources } = this.player.state;
        if (sources !== this.knownSources) {
            this.knownSources = sources;
            if (learn(this.stored, { sources })) this.store();
        }
        this.state.power = Boolean(power);
        if (volume !== null) this.state.volume = Math.min(100, volume);
        if (mute !== null) this.state.mute = mute;

        const source = this.player.source;
        if (source) {
            this.state.input = identifier(source.systemName);
            if (source.systemName !== this.shownSource && !this.inputs.has(this.state.input)) {
                this.log.info(`${this.label}: the player is on source "${source.systemName}", which is not one of the inputs`);
            }
            this.shownSource = source.systemName;
        }
        this.updateHomeKit();
    }

    updateHomeKit() {
        const C = this.Characteristic;
        const failure = this.noResponse ? this.communicationFailure() : undefined;
        this.tv.updateCharacteristic(C.Active, failure ?? (this.state.power ? C.Active.ACTIVE : C.Active.INACTIVE));
        this.tv.updateCharacteristic(C.ActiveIdentifier, failure ?? this.state.input);
        this.speaker.updateCharacteristic(C.Volume, failure ?? this.state.volume);
        this.speaker.updateCharacteristic(C.Mute, failure ?? this.state.mute);
    }

    async readInformation(model) {
        const C = this.Characteristic;
        const info = this.accessory.getService(this.Service.AccessoryInformation);
        try {
            const { serial, software } = await this.player.getInformation();
            if (learn(this.stored, { model, serial, software })) this.store();
            if (model && !this.config.model) info.updateCharacteristic(C.Model, model);
            if (serial) info.updateCharacteristic(C.SerialNumber, serial);
            if (software) info.updateCharacteristic(C.FirmwareRevision, software);
            this.log.info(`${this.label}: ${model || 'model unknown'}, serial ${serial || 'unknown'}` +
                (software ? `, software ${software}` : ''));
        } catch (error) {
            this.log.debug(`${this.label}: could not read serial number and software version: ${error.message}`);
        }
    }

    // --- Commands from HomeKit ---

    // Run a command; a failure is logged and shown in HomeKit as no response
    async command(description, action) {
        try {
            return await action();
        } catch (error) {
            this.log.error(`${this.label}: ${description} failed: ${error.message}`);
            throw this.communicationFailure();
        }
    }

    async setPower(on) {
        this.log.info(`${this.label}: turning ${on ? 'on' : 'off'}`);
        await this.command(`turning ${on ? 'on' : 'off'}`, () => this.player.setPower(on));
    }

    // Selecting an input of a receiver that is off turns it on first
    async selectInput(id) {
        const input = this.inputs.get(id);
        if (!input) {
            this.log.warn(`${this.label}: HomeKit selected an unknown input (${id})`);
            return;
        }
        const name = this.stored.inputs[input.systemName]?.name || input.name;
        this.log.info(`${this.label}: selecting input ${name}`);
        await this.command(`selecting input ${name}`, async () => {
            await this.player.connect();
            if (!this.player.state.power) await this.player.setPower(true);
            await this.player.setSource(input.systemName);
        });
    }

    async setVolume(volume) {
        await this.command('setting the volume', async () => {
            const set = await this.player.setVolume(volume);
            this.log.info(`${this.label}: volume ${set}${set < volume ? ` (${volume} is over the player's volume limit)` : ''}`);
        });
    }

    async setMute(mute) {
        this.log.info(`${this.label}: ${mute ? 'muting' : 'unmuting'}`);
        await this.command(mute ? 'muting' : 'unmuting', () => this.player.setMute(mute));
    }

    async volumeStep(up) {
        this.log.debug(`${this.label}: volume ${up ? 'up' : 'down'}`);
        await this.command(`volume ${up ? 'up' : 'down'}`, () => this.player.volumeStep(up));
    }

    // --- Names and visibility set in HomeKit, and what the player reported,
    // kept across restarts ---

    store(change) {
        change?.(this.stored);
        try {
            writeStored(this.storageFile, this.stored);
        } catch (error) {
            this.log.warn(`${this.label}: could not save its settings: ${error.message}`);
        }
    }

    storeInput(systemName, change) {
        this.store(stored => {
            stored.inputs[systemName] = { ...stored.inputs[systemName], ...change };
        });
    }
}

// HomeKit identifies inputs by number. The number comes from the system name
// (FNV-1a hash), so it stays the same when the player's sources change, and
// scenes and automations keep selecting the same input.
function identifier(systemName) {
    let hash = 0x811C9DC5;
    for (const byte of Buffer.from(systemName)) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
    return (hash & 0x7FFFFFFF) || 1;
}

// The numbers need four bytes, where hap.encode() would only keep one
function uint32(number) {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32LE(number);
    return buffer;
}

module.exports = { LinnReceiver, identifier };
