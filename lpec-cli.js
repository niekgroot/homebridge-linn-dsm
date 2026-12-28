#!/usr/bin/env node
// Checks the connection to a player with the plugin's own LPEC client.
//
//   node lpec-cli.js [--debug] HOST[:PORT] COMMAND [VALUE]
//
// Commands: status, sources, watch, power on|off, volume 0-100, volume up|down,
// mute on|off, source SYSTEM_NAME (e.g. "Net Aux")

const { LinnPlayer } = require('./Lpec.js');

const args = process.argv.slice(2);
let debug = false;
while (args[0] && args[0].startsWith('--')) {
    const option = args.shift();
    if (option === '--debug') debug = true;
    else fail(`Unknown option ${option}`);
}
const [target, command, ...rest] = args;
const value = rest.join(' ');
const match = /^([^:]+)(?::(\d+))?$/.exec(target || '');
if (!match || !command) fail('Usage: node lpec-cli.js [--debug] HOST[:PORT] COMMAND [VALUE]');

const log = { debug: message => { if (debug) console.error(message); } };
const player = new LinnPlayer({ host: match[1], port: match[2] ? Number(match[2]) : undefined, log });
const onOff = () => {
    if (value !== 'on' && value !== 'off') fail(`${command} needs on or off`);
    return value === 'on';
};
const status = () => {
    const { power, volume, mute, volumeLimit } = player.state;
    return { power, source: player.source?.systemName, volume, mute, volumeLimit };
};

const commands = {
    async status() {
        const { model, room, productName } = player.state;
        return { ...status(), model, room, name: productName, ...await player.getInformation() };
    },
    sources: async () => player.state.sources,
    watch() {
        console.log(status());
        player.on('change', () => console.log(new Date().toISOString(), status()));
        return new Promise((resolve, reject) => { player.socket.on('close', () => reject(new Error('the connection was closed'))); });
    },
    power: () => player.setPower(onOff()),
    mute: () => player.setMute(onOff()),
    volume() {
        if (value === 'up' || value === 'down') return player.volumeStep(value === 'up');
        if (!/^\d+$/.test(value) || Number(value) > 100) fail('volume needs 0-100, up or down');
        return player.setVolume(Number(value)).then(set => `volume ${set}`);
    },
    source: () => player.setSource(value)
};

if (!Object.hasOwn(commands, command)) fail(`Unknown command ${command}: use ${Object.keys(commands).join(', ')}`);
player.connect()
    .then(() => commands[command]())
    .then(result => console.log(result === undefined ? 'OK' : result))
    .catch(error => {
        console.error(`Error: ${error.message}`);
        process.exitCode = 1;
    })
    .finally(() => player.close());

function fail(message) {
    console.error(message);
    process.exit(2);
}
