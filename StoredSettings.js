// What is kept per receiver, by address, in linn-dsm/ in the Homebridge storage
// folder: names and visibility set in the Home app, and the model, serial
// number, software version and sources the player reported. Used by the plugin
// and by the settings page.

const fs = require('fs');
const path = require('path');

function storedFile(storagePath, { host, port }) {
    return path.join(storagePath, 'linn-dsm', `${host.replace(/[^A-Za-z0-9.-]/g, '_')}-${port || 23}.json`);
}

function readStored(file) {
    try {
        const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
        return { ...stored, inputs: stored.inputs || {}, sources: stored.sources || [] };
    } catch {
        return { inputs: {}, sources: [] };
    }
}

function writeStored(file, stored) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(stored, null, 2));
}

// The sources to offer as inputs: all but the player's internal ones. Those
// hidden in the Linn app are included, as the player can still switch to them.
function usableSources(sources) {
    return sources.filter(source => source.type !== 'Private')
        .map(({ systemName, name, type, visible }) => ({ systemName, name, type, visible }));
}

// Take over what a player reports; what it does not report does not erase what
// is known. Returns whether anything changed.
function learn(stored, { model, serial, software, sources }) {
    const before = JSON.stringify(stored);
    if (model) stored.model = model;
    if (serial) stored.serial = serial;
    if (software) stored.software = software;
    if (sources?.length) stored.sources = usableSources(sources);
    return JSON.stringify(stored) !== before;
}

module.exports = { storedFile, readStored, writeStored, learn, usableSources };
