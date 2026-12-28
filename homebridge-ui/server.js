// Server side of the custom settings page. Its test only reads from the player
// (state, sources, model, serial number, software version): it never sends a
// command that changes the player. It saves what it read where the plugin
// keeps it.
const net = require('node:net');
const { HomebridgePluginUiServer, RequestError } = require('@homebridge/plugin-ui-utils');
const { LinnPlayer, DEFAULT_PORT } = require('../Lpec.js');
const { storedFile, readStored, writeStored, learn } = require('../StoredSettings.js');

const HOSTNAME_PATTERN = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*\.?$/;

class LinnDSMUiServer extends HomebridgePluginUiServer {
    constructor() {
        super();
        this.onRequest('/test', this.test.bind(this));
        // What is saved for a player, which need not be reachable for it
        this.onRequest('/known', ({ host, port }) => {
            const { model, sources } = readStored(this.file(String(host), port));
            return { model: model ?? '', sources };
        });
        this.ready();
    }

    file(host, port) {
        return storedFile(this.homebridgeStoragePath, { host, port });
    }

    async test(payload = {}) {
        const host = typeof payload.host === 'string' ? payload.host.trim() : '';
        if (!host || (net.isIP(host) === 0 && (!HOSTNAME_PATTERN.test(host) || /^[\d.]+$/.test(host)))) {
            throw new RequestError('Enter a valid IP address or hostname.', { status: 400 });
        }
        const port = Number(payload.port ?? DEFAULT_PORT);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new RequestError('The port must be 1 to 65535.', { status: 400 });
        }

        const player = new LinnPlayer({ host, port, timeout: 5000 });
        try {
            await player.connect();
            const { power, volume, mute, volumeLimit, model, room, sources } = player.state;
            const { serial, software } = await player.getInformation();
            this.save(this.file(host, port), { model, serial, software, sources });
            return {
                power, volume, mute, volumeLimit, model, room, serial, software,
                source: player.source?.name ?? '',
                sources: sources.filter(source => source.visible).map(({ systemName, name }) => ({ systemName, name }))
            };
        } catch (error) {
            const message = error.code === 'ECONNREFUSED'
                ? `${host} refused the connection. Check that this is the address of a Linn DSM.`
                : ['ETIMEDOUT', 'EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH'].includes(error.code)
                    ? `could not connect to ${host}. Check the address, and that the player has mains power and is on the network.`
                    : error.code === 'ENOTFOUND'
                        ? `${host} is not a known hostname.`
                        : error.code === 'ENOREPLY'
                            ? `${host} accepted the connection but did not answer. A player ignores connections over its limit of about four: close other LPEC connections, and test again.`
                            : error.message;
            throw new RequestError(message, { status: 502 });
        } finally {
            player.close();
        }
    }

    save(file, information) {
        try {
            const stored = readStored(file);
            if (learn(stored, information)) writeStored(file, stored);
        } catch (error) {
            console.error(`Could not save what the player reported: ${error.message}`);
        }
    }
}

new LinnDSMUiServer();
