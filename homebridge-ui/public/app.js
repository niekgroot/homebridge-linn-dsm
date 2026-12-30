// Custom settings page. Changes are passed to the Homebridge settings window with
// updatePluginConfig(); its Save button writes them to the config. Testing a
// receiver only reads from it, and fills in its model and inputs (see ../server.js).
const PLATFORM_NAME = 'LinnDSM';
const DEFAULT_NAME = 'Linn DSM'; // shown as the log prefix
const DEFAULTS = { port: 23, timeout: 5, noResponseAfter: 30 };

const container = document.getElementById('receivers');
const pageStatus = document.getElementById('page-status');
const addReceiverButton = document.getElementById('add-receiver');

let configs = null;  // all platform configs of this plugin, as loaded
let receivers = [];   // receivers being edited, see fromConfig
let nextKey = 0;     // keeps each receiver's test result with it when others are removed

function element(tag, properties = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(properties)) {
        if (key.includes('-')) node.setAttribute(key, value);
        else node[key] = value;
    }
    for (const child of children) if (child) node.append(child);
    return node;
}

// The player's name for a source, from its last test
function sourceName(receiver, systemName) {
    return receiver.sources.find(source => source.systemName === systemName)?.name ?? systemName;
}

function setPageStatus(message, kind = '') {
    pageStatus.textContent = message;
    pageStatus.className = `mb-2 ${kind === 'error' ? 'text-danger' : 'note'}`;
}

// --- Config <-> editing state ---

function fromConfig(config = {}) {
    const text = value => (value === undefined || value === null ? '' : String(value));
    return {
        key: nextKey++,
        name: text(config.name),
        host: text(config.host),
        port: text(config.port ?? DEFAULTS.port),
        model: text(config.model),
        timeout: text(config.timeout ?? DEFAULTS.timeout),
        noResponseAfter: text(config.noResponseAfter ?? DEFAULTS.noResponseAfter),
        inputs: (Array.isArray(config.inputs) ? config.inputs : []).map(input => ({
            name: text(input?.name),
            source: text(input?.source)
        })),
        sources: [], // [{ systemName, name, visible }] the player has, once known
        test: null // { state: 'testing' | 'ok' | 'error', result | message }
    };
}

function toInteger(value, fallback) {
    const number = Number(String(value).trim());
    return String(value).trim() !== '' && Number.isInteger(number) ? number : fallback;
}

// The config of a receiver; defaults are left out. Null if it cannot be saved.
function toConfig(receiver) {
    const name = receiver.name.trim();
    const host = receiver.host.trim();
    if (!name || !host) return null;

    const config = { name, host };
    const port = toInteger(receiver.port, DEFAULTS.port);
    if (port !== DEFAULTS.port) config.port = port;
    if (receiver.model.trim()) config.model = receiver.model.trim();
    const timeout = toInteger(receiver.timeout, DEFAULTS.timeout);
    if (timeout !== DEFAULTS.timeout) config.timeout = timeout;
    const noResponseAfter = toInteger(receiver.noResponseAfter, DEFAULTS.noResponseAfter);
    if (noResponseAfter !== DEFAULTS.noResponseAfter) config.noResponseAfter = noResponseAfter;

    const inputs = receiver.inputs
        .filter(input => input.source)
        .map(input => ({ name: input.name.trim() || sourceName(receiver, input.source), source: input.source }));
    if (inputs.length) config.inputs = inputs;
    return config;
}

function identity(receiver) {
    return `${receiver.host.trim().toLowerCase()}:${toInteger(receiver.port, DEFAULTS.port)}`;
}

// What is wrong with a receiver, as shown below it
function problems(receiver) {
    const list = [];
    if (!receiver.name.trim() || !receiver.host.trim()) {
        list.push('Enter a name and an IP address or hostname; until then this receiver is not saved.');
    }
    const port = Number(receiver.port);
    if (receiver.port.trim() && !(Number.isInteger(port) && port >= 1 && port <= 65535)) list.push('The port must be 1 to 65535.');
    const timeout = Number(receiver.timeout);
    if (receiver.timeout.trim() && !(timeout >= 1 && timeout <= 30)) list.push('The timeout must be 1 to 30 seconds.');
    const noResponseAfter = Number(receiver.noResponseAfter);
    if (receiver.noResponseAfter.trim() && !(Number.isInteger(noResponseAfter) && noResponseAfter >= 0 && noResponseAfter <= 300)) {
        list.push('No Response after must be 0 to 300 seconds.');
    }

    const seen = new Set();
    for (const input of receiver.inputs) {
        if (!input.source) continue;
        if (seen.has(input.source)) list.push(`${sourceName(receiver, input.source)} is chosen more than once: it is shown once.`);
        seen.add(input.source);
    }
    if (receiver.host.trim() && receivers.some(other => other !== receiver && identity(other) === identity(receiver))) {
        list.push('Another receiver has the same address and port: only the first is used.');
    }
    return list;
}

async function updateConfig() {
    if (!configs) return;
    let config = configs.find(entry => entry.platform === PLATFORM_NAME);
    if (!config) {
        config = { platform: PLATFORM_NAME, name: DEFAULT_NAME };
        configs.push(config);
    }
    if (!config.name) config.name = DEFAULT_NAME;
    config.receivers = receivers.map(toConfig).filter(Boolean);

    try {
        await homebridge.updatePluginConfig(configs);
    } catch (error) {
        setPageStatus(`Could not update the configuration: ${error.message}`, 'error');
    }
}

// After a change to a field: pass it on and refresh the receiver's notes,
// without re-rendering (which would move the focus).
function edited(receiver) {
    renderProblems(receiver);
    updateConfig();
}

// After a change to the list of receivers or inputs
function changed() {
    render();
    updateConfig();
}

// --- Rendering ---

const problemNodes = new Map(); // receiver key -> its notes element
const testNodes = new Map();    // receiver key -> { button, status, inputs } to update after a test

function renderProblems(receiver) {
    const node = problemNodes.get(receiver.key);
    if (!node) return;
    node.replaceChildren(...problems(receiver).map(text =>
        element('div', { className: 'note text-warning', textContent: text })));
}

function field(receiver, key, label, { type = 'text', placeholder = '', note = '', width = '' } = {}) {
    const id = `receiver-${receiver.key}-${key}`;
    const input = element('input', {
        className: 'form-control', id, type, value: receiver[key], placeholder, autocomplete: 'off'
    });
    input.addEventListener('input', () => {
        receiver[key] = input.value;
        edited(receiver);
    });
    return element('div', { className: `mb-2 ${width}` }, [
        element('label', { className: 'form-label', htmlFor: id, textContent: label }),
        input,
        note ? element('div', { className: 'note mt-1', textContent: note }) : null
    ]);
}

// Fill in what is known of a receiver where its fields are empty, or replace
// what they have. Sources hidden in the Linn app are not added, only offered.
function fillIn(receiver, { model, sources = [] }, replace = false) {
    receiver.sources = sources;
    if (model && (replace || !receiver.model.trim())) {
        receiver.model = model;
        const input = document.getElementById(`receiver-${receiver.key}-model`);
        if (input) input.value = model;
    }
    if (sources.length && (replace || !receiver.inputs.length)) {
        receiver.inputs = sources.filter(source => source.visible !== false).map(({ systemName, name }) => ({ name, source: systemName }));
    }
}

function testStatus(receiver) {
    const test = receiver.test;
    if (!test) return element('div', { className: 'note mt-1', textContent: 'Not tested yet.' });
    if (test.state === 'testing') return element('div', { className: 'note mt-1', textContent: 'Testing…' });
    if (test.state === 'error') return element('div', { className: 'text-danger mt-1', textContent: `Failed: ${test.message}` });

    const r = test.result;
    const parts = [r.power ? 'on' : 'off', `input ${r.source || 'unknown'}`];
    if (r.volume !== null) parts.push(`volume ${r.volume}${r.mute ? ', muted' : ''} (limit ${r.volumeLimit ?? 100})`);
    const about = [r.model, r.room && `room ${r.room}`, r.serial && `serial ${r.serial}`, r.software && `software ${r.software}`].filter(Boolean).join(', ');
    return element('div', { className: 'text-success mt-1', textContent: `OK: ${about || 'connected'}. Now ${parts.join(', ')}.` });
}

function renderInputs(receiver) {
    const box = element('div', { className: 'mb-2' }, [
        element('div', { className: 'form-label', textContent: 'Inputs' }),
        element('div', {
            className: 'note mb-2',
            textContent: 'Shown in this order. Rename them, or remove those you do not want. Keep inputs the player switches to by itself, such as Spotify and Net Aux (AirPlay).'
        })
    ]);

    receiver.inputs.forEach((input, index) => {
        const nameInput = element('input', {
            className: 'form-control name', type: 'text', value: input.name,
            placeholder: input.source ? sourceName(receiver, input.source) : 'Name', 'aria-label': 'Input name'
        });
        nameInput.addEventListener('input', () => {
            input.name = nameInput.value;
            edited(receiver);
        });

        const select = element('select', { className: 'form-select source', 'aria-label': 'Input source' });
        select.append(element('option', { value: '', textContent: 'Choose a source…' }));
        const choices = [...receiver.sources];
        // Keep a source the player did not list, or that was set before a test
        if (input.source && !choices.some(source => source.systemName === input.source)) {
            choices.push({ systemName: input.source, name: input.source });
        }
        for (const { systemName, name } of choices) {
            select.append(element('option', {
                value: systemName, textContent: name === systemName ? name : `${name} (${systemName})`
            }));
        }
        select.value = input.source;
        select.addEventListener('change', () => {
            // A name that was the old source's own follows the new source
            if (!input.name.trim() || input.name === sourceName(receiver, input.source)) input.name = sourceName(receiver, select.value);
            input.source = select.value;
            changed();
        });

        const button = (text, title, action, disabled = false) => {
            const node = element('button', {
                className: 'btn btn-sm btn-outline-secondary', type: 'button', textContent: text, title, disabled
            });
            node.setAttribute('aria-label', title);
            node.addEventListener('click', action);
            return node;
        };
        const move = offset => () => {
            const [moved] = receiver.inputs.splice(index, 1);
            receiver.inputs.splice(index + offset, 0, moved);
            changed();
        };

        box.append(element('div', { className: 'input-row' }, [
            nameInput,
            select,
            button('↑', 'Move up', move(-1), index === 0),
            button('↓', 'Move down', move(1), index === receiver.inputs.length - 1),
            button('✕', 'Remove input', () => {
                receiver.inputs.splice(index, 1);
                changed();
            })
        ]));
    });

    if (!receiver.inputs.length) {
        box.append(element('div', { className: 'note mb-2', textContent: 'No inputs yet: Test and configure adds them.' }));
    }

    const buttons = element('div', { className: 'd-flex flex-wrap gap-2' });
    const addButton = element('button', { className: 'btn btn-sm btn-outline-primary', type: 'button', textContent: 'Add input' });
    addButton.addEventListener('click', () => {
        receiver.inputs.push({ name: '', source: '' });
        changed();
    });
    buttons.append(addButton);

    // The sources the player has that are not listed yet
    for (const { systemName, name, visible } of receiver.sources) {
        if (receiver.inputs.some(input => input.source === systemName)) continue;
        const addReported = element('button', {
            className: 'btn btn-sm btn-outline-success', type: 'button',
            textContent: `Add ${name}${visible === false ? ' (hidden in the Linn app)' : ''}`
        });
        addReported.addEventListener('click', () => {
            receiver.inputs.push({ name, source: systemName });
            changed();
        });
        buttons.append(addReported);
    }
    box.append(buttons);
    return box;
}

function renderReceiver(receiver, index) {
    const body = element('div', { className: 'card-body' });

    body.append(field(receiver, 'name', 'Name', { placeholder: 'Living Room Linn' }));

    // Address with its Test button
    const hostId = `receiver-${receiver.key}-host`;
    const hostInput = element('input', {
        className: 'form-control', id: hostId, type: 'text', value: receiver.host, autocomplete: 'off', placeholder: '192.0.2.40'
    });
    hostInput.addEventListener('input', () => {
        receiver.host = hostInput.value;
        edited(receiver);
    });
    const testButton = element('button', {
        className: 'btn btn-secondary', type: 'button', textContent: 'Test and configure', disabled: receiver.test?.state === 'testing'
    });
    testButton.addEventListener('click', () => testReceiver(receiver, true));
    const status = element('div', { role: 'status', 'aria-live': 'polite' }, [testStatus(receiver)]);
    body.append(element('div', { className: 'mb-2' }, [
        element('label', { className: 'form-label', htmlFor: hostId, textContent: 'IP address or hostname' }),
        element('div', { className: 'input-group' }, [hostInput, testButton]),
        element('div', {
            className: 'note mt-1',
            textContent: 'Test and configure replaces the model and inputs below with the player\'s own. Nothing is kept until you save.'
        }),
        status
    ]));

    const inputs = element('div', {}, [renderInputs(receiver)]);
    testNodes.set(receiver.key, { button: testButton, status, inputs });
    body.append(inputs);

    body.append(element('details', { className: 'mb-2' }, [
        element('summary', { textContent: 'Advanced' }),
        element('div', { className: 'row mt-2' }, [
            field(receiver, 'model', 'Model', { width: 'col-sm-4', note: 'Shown in HomeKit. Set by Test and configure.' }),
            field(receiver, 'port', 'Port', { type: 'number', width: 'col-sm-4', note: 'LPEC, normally 23.' }),
            field(receiver, 'timeout', 'Response timeout (seconds)', { type: 'number', width: 'col-sm-4' }),
            field(receiver, 'noResponseAfter', 'No Response after not answering for (seconds)', {
                type: 'number', width: 'col-sm-4',
                note: 'Until then, HomeKit shows the player as it was. 0: at once.'
            })
        ])
    ]));

    const notes = element('div', { className: 'mb-2' });
    problemNodes.set(receiver.key, notes);
    body.append(notes);

    const removeButton = element('button', { className: 'btn btn-sm btn-outline-danger', type: 'button', textContent: 'Remove receiver' });
    removeButton.addEventListener('click', () => {
        receivers.splice(index, 1);
        changed();
    });
    body.append(removeButton);

    return element('div', { className: 'card mb-3' }, [body]);
}

// Show a receiver's test state, without re-rendering the page (which would move
// the focus from a field being edited)
function renderTest(receiver) {
    const nodes = testNodes.get(receiver.key);
    if (!nodes) return;
    nodes.button.disabled = receiver.test?.state === 'testing';
    nodes.status.replaceChildren(testStatus(receiver));
    nodes.inputs.replaceChildren(renderInputs(receiver)); // shows the inputs found
}

function render() {
    problemNodes.clear();
    testNodes.clear();
    container.replaceChildren(...receivers.map(renderReceiver));
    receivers.forEach(renderProblems);
    if (!receivers.length) {
        container.append(element('p', { className: 'note', textContent: 'No receivers yet: add one.' }));
    }
}

// --- Testing (read-only) ---

// configure: replace the model and inputs, instead of filling in empty ones
async function testReceiver(receiver, configure = false) {
    if (!receiver.host.trim()) {
        receiver.test = { state: 'error', message: 'enter an IP address or hostname first.' };
        renderTest(receiver);
        return;
    }
    receiver.test = { state: 'testing' };
    renderTest(receiver);
    try {
        const result = await homebridge.request('/test', {
            host: receiver.host.trim(),
            port: toInteger(receiver.port, DEFAULTS.port)
        });
        receiver.test = { state: 'ok', result };
        fillIn(receiver, result, configure);
        edited(receiver);
    } catch (error) {
        receiver.test = { state: 'error', message: error.message };
    }
    renderTest(receiver);
}

// --- Start ---

async function load() {
    try {
        configs = await homebridge.getPluginConfig();
        const config = configs.find(entry => entry.platform === PLATFORM_NAME);
        receivers = (Array.isArray(config?.receivers) ? config.receivers : []).map(fromConfig);
        const before = JSON.stringify(receivers);
        await Promise.all(receivers.filter(receiver => receiver.host.trim()).map(async receiver => {
            fillIn(receiver, await homebridge.request('/known', {
                host: receiver.host.trim(),
                port: toInteger(receiver.port, DEFAULTS.port)
            }).catch(() => ({})));
        }));
        render();
        if (JSON.stringify(receivers) !== before) updateConfig();
        return true;
    } catch (error) {
        setPageStatus(`Could not load the plugin configuration: ${error.message}`, 'error');
        addReceiverButton.disabled = true;
        return false;
    }
}

addReceiverButton.addEventListener('click', () => {
    const receiver = fromConfig();
    receivers.push(receiver);
    changed();
    document.getElementById(`receiver-${receiver.key}-name`)?.focus();
});

// Test the configured receivers straight away (read-only), one at a time. This
// keeps the model and inputs that are set.
load().then(async loaded => {
    if (!loaded) return;
    for (const receiver of [...receivers]) {
        if (receiver.host.trim()) await testReceiver(receiver);
    }
});
