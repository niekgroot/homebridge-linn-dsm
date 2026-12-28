// Client for Linn DS and DSM players over LPEC (Linn Protocol for Eventing and
// Control): lines of text over TCP port 23, giving access to the same OpenHome
// services the Linn app uses over UPnP. One connection stays open: the player
// sends its state when subscribed to, and every change after that.
// Protocol: https://docs.linn.co.uk/wiki/index.php/Developer:LPEC

const net = require('net');
const { EventEmitter } = require('events');

const DEFAULT_PORT = 23;

// Version 1 of the services has every action used here, and newer firmware
// still accepts it
const PRODUCT = 'Ds/Product 1';
const VOLUME = 'Ds/Volume 1';

// Time between connection attempts: the first is soon, for a player that restarts
const RECONNECT_MS = [1000, 2000, 5000, 10000, 30000];
// Attempts in a row that must fail before the player is reported unreachable
const UNREACHABLE_ATTEMPTS = 2;
// After connecting, older firmware answers the first line sent with a spurious
// error (a documented bug): an empty line is sent, and errors are ignored this long
const FIRST_LINE_MS = 200;
// After a command, a check could still read the old state: checks this soon
// after one are only used to see that the connection works
const COMMAND_SETTLE_MS = 10000;

class LpecError extends Error {}

const ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };

function unescapeXml(text) {
    return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|quot|apos|amp));/gi, (match, hex, decimal, name) => {
        if (name) return ENTITIES[name.toLowerCase()];
        const code = hex ? parseInt(hex, 16) : Number(decimal);
        return code <= 0x10FFFF ? String.fromCodePoint(code) : match;
    });
}

function escapeXml(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

// The quoted arguments of a RESPONSE
function parseArguments(text) {
    return [...text.matchAll(/"([^"]*)"/g)].map(match => unescapeXml(match[1]));
}

// The variables of an EVENT: name "value" name "value"
function parseVariables(text) {
    return Object.fromEntries([...text.matchAll(/(\S+) "([^"]*)"/g)].map(match => [match[1], unescapeXml(match[2])]));
}

// The source list. A source's index is its place in the list, hidden sources
// included. Indexes and names can change; the system name does not.
function parseSources(xml) {
    return [...xml.matchAll(/<Source>(.*?)<\/Source>/gs)].map(([, source], index) => {
        const read = tag => unescapeXml(new RegExp(`<${tag}>(.*?)</${tag}>`, 's').exec(source)?.[1] ?? '').trim();
        const name = read('Name');
        return {
            index,
            systemName: read('SystemName') || name,
            name: name || read('SystemName'),
            type: read('Type'),
            visible: isTrue(read('Visible'))
        };
    });
}

function isTrue(value) {
    return value === '1' || String(value).toLowerCase() === 'true';
}

// Events:
//   connected              the state has been read
//   change                 the state changed
//   unreachable (error)    the player could not be reached, or was lost and did not come back
class LinnPlayer extends EventEmitter {
    constructor({ host, port = DEFAULT_PORT, timeout = 5000, checkInterval = 30000, log = {} }) {
        super();
        this.host = host;
        this.port = port;
        this.timeout = timeout;
        this.checkInterval = checkInterval;
        this.debug = message => log.debug?.(`${host}: ${message}`);
        this.connected = false;
        this.resetState();
    }

    resetState() {
        this.state = {
            power: undefined, sourceIndex: undefined, sources: [],
            volume: null, mute: null, volumeLimit: null, // null on a player without volume control
            model: '', room: '', productName: ''
        };
    }

    // The source the player is on
    get source() {
        return this.state.sources.find(source => source.index === this.state.sourceIndex);
    }

    // --- Connection ---

    // Connect, and stay connected until close()
    start() {
        this.staying = true;
        this.failures = 0;
        this.connect().catch(() => {}); // reported by 'unreachable'
    }

    close() {
        this.staying = false;
        clearTimeout(this.reconnectTimer);
        this.drop(new LpecError('the connection was closed'));
    }

    // Connect and read the state, once: a second call waits for the first
    connect() {
        if (this.connected) return Promise.resolve();
        if (!this.connecting) {
            clearTimeout(this.reconnectTimer);
            this.connecting = this.open()
                .then(() => {
                    this.failures = 0;
                    this.connected = true;
                    this.scheduleCheck();
                    this.emit('connected');
                })
                .catch(error => {
                    this.drop(error);
                    if (this.staying) this.retryLater(error);
                    throw error;
                })
                .finally(() => { this.connecting = undefined; });
        }
        return this.connecting;
    }

    retryLater(error) {
        this.failures = (this.failures || 0) + 1;
        this.debug(`not connected (${error.message}), attempt ${this.failures}`);
        if (this.failures === UNREACHABLE_ATTEMPTS) this.emit('unreachable', error);
        this.reconnectSoon();
    }

    reconnectSoon() {
        clearTimeout(this.reconnectTimer);
        const ms = RECONNECT_MS[Math.min(this.failures, RECONNECT_MS.length - 1)];
        this.reconnectTimer = setTimeout(() => this.connect().catch(() => {}), ms);
    }

    async open() {
        this.queue = [];      // commands not sent yet
        this.pending = null;  // the command sent, waiting for its reply
        this.subscriptions = new Map(); // id -> service
        this.resetState();

        await this.openSocket();
        const socket = this.socket;
        socket.write('\r\n');
        await new Promise(resolve => setTimeout(resolve, FIRST_LINE_MS));
        if (this.socket !== socket) throw this.dropped;

        await this.subscribe('Ds/Product');
        // A player without volume control has no Volume service
        await this.subscribe('Ds/Volume').catch(error => {
            if (!(error instanceof LpecError) || !error.code) throw error;
            this.debug(`no volume control (${error.message})`);
        });
        // The initial event follows the reply to a subscription, but not
        // necessarily at once; by the next reply it has arrived
        await this.check();
        if (!this.state.sources.length) {
            const [xml] = await this.action(PRODUCT, 'SourceXml');
            this.state.sources = parseSources(xml ?? '');
        }
    }

    openSocket() {
        return new Promise((resolve, reject) => {
            const socket = net.connect({ host: this.host, port: this.port });
            this.socket = socket;
            socket.setEncoding('utf8');
            socket.setKeepAlive(true, 30000);
            socket.setNoDelay(true);

            const fail = error => {
                reject(error);
                if (this.socket === socket) this.lost(error);
            };
            const timer = setTimeout(() => {
                const error = new LpecError(`no connection within ${this.timeout / 1000} seconds`);
                error.code = 'ETIMEDOUT';
                fail(error);
            }, this.timeout);

            let buffer = '';
            socket.on('connect', () => {
                clearTimeout(timer);
                resolve();
            });
            socket.on('data', data => {
                buffer += data;
                const lines = buffer.split(/\r?\n/);
                buffer = lines.pop();
                for (const line of lines) if (this.socket === socket && line) this.receive(line);
            });
            socket.on('error', error => {
                clearTimeout(timer);
                fail(error);
            });
            socket.on('close', () => {
                clearTimeout(timer);
                fail(new LpecError('the player closed the connection'));
            });
        });
    }

    // Close the socket and fail what was waiting for it
    drop(error) {
        clearTimeout(this.checkTimer);
        this.connected = false;
        this.dropped = error;
        const socket = this.socket;
        this.socket = undefined;
        socket?.destroy();
        const waiting = [this.pending, ...(this.queue || [])].filter(Boolean);
        this.pending = null;
        this.queue = [];
        for (const command of waiting) {
            clearTimeout(command.timer);
            command.reject(error);
        }
    }

    // The connection failed: reconnect, unless connect() is still handling it
    lost(error) {
        const wasConnected = this.connected;
        this.drop(error);
        if (!wasConnected || !this.staying) return;
        this.debug(`connection lost (${error.message}), reconnecting`);
        this.reconnectSoon();
    }

    // --- Lines ---

    receive(line) {
        this.debug(`< ${line}`);
        const [, word, rest] = /^(\S+) ?(.*)$/.exec(line) || [];
        switch (word) {
            case 'RESPONSE':
                this.reply('ACTION', parseArguments(rest));
                break;
            case 'SUBSCRIBE':
                // Before the next line, which can be this subscription's event
                if (this.pending?.type === 'SUBSCRIBE') this.subscriptions.set(rest.trim(), this.pending.service);
                this.reply('SUBSCRIBE', rest.trim());
                break;
            case 'EVENT': {
                const [, id, variables] = /^(\d+) \d+ ?(.*)$/.exec(rest) || [];
                const service = this.subscriptions.get(id);
                if (service) this.applyEvent(service, parseVariables(variables));
                break;
            }
            case 'ERROR': {
                // Without a command waiting, this is the spurious first error
                if (!this.pending) break;
                const [, code, description] = /^(\d+) ?"?(.*?)"?$/.exec(rest) || [];
                const error = new LpecError(`the player answered: ${description ? unescapeXml(description) : rest}${code ? ` (error ${code})` : ''}`);
                error.code = Number(code) || rest;
                this.reply(null, null, error);
                break;
            }
            case 'BYEBYE':
                // The player is restarting, or its services are: start again
                if (rest.startsWith('Ds ')) this.lost(new LpecError('the player is restarting'));
                break;
            // ALIVE, and UNSUBSCRIBE when services stop: nothing to do
        }
    }

    reply(type, value, error) {
        const command = this.pending;
        if (!command || (type && command.type !== type)) return;
        clearTimeout(command.timer);
        this.pending = null;
        if (error) command.reject(error);
        else command.resolve(value);
        this.sendNext();
    }

    // Send a line and wait for its reply. One at a time, as replies do not say
    // what they are to.
    send(type, line, service) {
        return new Promise((resolve, reject) => {
            if (!this.socket) {
                reject(this.dropped ?? new LpecError('not connected'));
                return;
            }
            this.queue.push({ type, line, service, resolve, reject });
            this.sendNext();
        });
    }

    sendNext() {
        if (this.pending || !this.queue.length || !this.socket) return;
        const command = this.queue.shift();
        this.pending = command;
        // A late reply would be taken for the next command's, so reconnect
        command.timer = setTimeout(() => {
            const error = new LpecError(`no reply within ${this.timeout / 1000} seconds`);
            error.code = 'ENOREPLY';
            this.lost(error);
        }, this.timeout);
        this.debug(`> ${command.line}`);
        this.socket.write(`${command.line}\r\n`);
    }

    subscribe(service) {
        return this.send('SUBSCRIBE', `SUBSCRIBE ${service}`, service);
    }

    action(service, name, ...values) {
        return this.send('ACTION', [`ACTION ${service} ${name}`, ...values.map(value => `"${escapeXml(value)}"`)].join(' '));
    }

    // --- State ---

    applyEvent(service, variables) {
        const change = {};
        const take = (name, key, convert) => {
            if (variables[name] !== undefined) change[key] = convert(variables[name]);
        };
        if (service === 'Ds/Product') {
            take('Standby', 'power', value => !isTrue(value));
            take('SourceIndex', 'sourceIndex', Number);
            take('SourceXml', 'sources', parseSources);
            take('ModelName', 'model', String);
            take('ProductRoom', 'room', String);
            take('ProductName', 'productName', String);
        } else {
            take('Volume', 'volume', Number);
            take('Mute', 'mute', isTrue);
            take('VolumeLimit', 'volumeLimit', Number);
        }
        this.setState(change);
    }

    setState(change) {
        Object.assign(this.state, change);
        if (this.connected && Object.keys(change).length) this.emit('change');
    }

    // Ask for the state now and then: this finds a connection that no longer
    // works, and corrects a state that no event came for
    async check() {
        const asked = Date.now();
        const [standby] = await this.action(PRODUCT, 'Standby');
        const [index] = await this.action(PRODUCT, 'SourceIndex');
        if (asked - (this.commandAt ?? 0) < COMMAND_SETTLE_MS || this.commandAt > asked) return;
        const power = !isTrue(standby);
        const sourceIndex = Number(index);
        if (power !== this.state.power || sourceIndex !== this.state.sourceIndex) this.setState({ power, sourceIndex });
    }

    scheduleCheck() {
        clearTimeout(this.checkTimer);
        this.checkTimer = setTimeout(async () => {
            const socket = this.socket;
            try {
                await this.check();
            } catch (error) {
                this.debug(`check failed: ${error.message}`);
            }
            if (this.connected && this.socket === socket) this.scheduleCheck();
        }, this.checkInterval);
    }

    // Serial number and software version, from Linn's own service
    async getInformation() {
        const read = name => this.action('Ds/Volkano 1', name).then(([value]) => value ?? '', error => {
            if (typeof error.code !== 'number') throw error;
            return '';
        });
        return { serial: await read('ProductId'), software: await read('SoftwareVersion') };
    }

    // --- Commands ---

    // Send a command, connecting first if needed. The new state is taken over
    // at the reply; events follow with what the player made of it.
    async command(service, name, values, change) {
        await this.connect();
        this.commandAt = Date.now();
        await this.action(service, name, ...values);
        this.commandAt = Date.now();
        if (change) this.setState(change);
    }

    setPower(on) {
        return this.command(PRODUCT, 'SetStandby', [on ? 0 : 1], { power: on });
    }

    // By system name, as indexes change when sources are hidden or added
    async setSource(systemName) {
        await this.connect();
        const source = this.state.sources.find(source => source.systemName === systemName);
        if (!source) throw new LpecError(`the player has no source "${systemName}"`);
        await this.command(PRODUCT, 'SetSourceIndex', [source.index], { sourceIndex: source.index });
    }

    // The volume the Linn app shows. More than the player's own volume limit is
    // set to the limit. Returns the volume that was set.
    async setVolume(volume) {
        await this.connect();
        this.requireVolume();
        const value = Math.max(0, Math.min(volume, this.state.volumeLimit ?? 100));
        await this.command(VOLUME, 'SetVolume', [value], { volume: value });
        return value;
    }

    async volumeStep(up) {
        await this.connect();
        this.requireVolume();
        const { volume, volumeLimit } = this.state;
        if (up ? volume >= (volumeLimit ?? 100) : volume <= 0) return;
        await this.command(VOLUME, up ? 'VolumeInc' : 'VolumeDec', []);
    }

    async setMute(mute) {
        await this.connect();
        this.requireVolume();
        await this.command(VOLUME, 'SetMute', [mute ? 1 : 0], { mute });
    }

    requireVolume() {
        if (this.state.volume === null) throw new LpecError('the player has no volume control');
    }
}

module.exports = { LinnPlayer, LpecError, DEFAULT_PORT };
