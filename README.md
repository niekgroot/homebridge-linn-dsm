# homebridge-linn-dsm

## Homebridge plugin

This plugin connects Homebridge to Linn DSM network players over the network. Each player appears in HomeKit as an AV receiver.

With it, you can control the player from the Apple Home app, the Remote in Control Center, Siri and HomeKit automations:

- Turn the player on and off (standby).
- Choose its input source.
- Set its volume and mute it, and use the Remote's volume buttons.
- See changes made on the player itself, with its remote, or in the Linn app, as they happen.

It does not control playback: no play, pause, tracks, presets or Songcast groups.

It was developed with a Sneaky DSM (software 4.117.592). Other DSM and DS players use the same protocol, but were not tested. A player without volume control only gets power and inputs.

### Protocol

The plugin uses Linn's [LPEC](https://docs.linn.co.uk/wiki/index.php/Developer:LPEC) (Linn Protocol for Eventing and Control): lines of text over TCP port 23. It gives access to the same OpenHome services (`Product` and `Volume`) that the Linn app uses over UPnP. Compared with UPnP, it needs no discovery, has a fixed port, and sends changes over the connection the plugin opens, so the player never has to connect back to Homebridge. That makes it work from a Docker container or another network segment without extra ports.

LPEC has no password and no encryption, and there is nothing to turn on: anything that can reach port 23 of the player can control it.

A player accepts about four LPEC connections. The plugin keeps one open; The settings page and `lpec-cli.js` briefly use another.

### Setup

1. Give the player a fixed IP address, or reserve one in the DHCP server.
2. In the plugin's settings, add a receiver, enter its name and address, and press **Test and configure**. It should show the model, current input and volume, add its inputs, and fill in the model under **Advanced**. Rename the inputs as you like, and remove those you do not want.
3. Save, and restart Homebridge.
4. [Add the receiver to the Home app](#adding-the-receiver-to-the-home-app).

### Configuration

Configure the plugin in the Homebridge Config UI. Its settings page has a card per receiver, with:

- **Name** and **IP address or hostname**.
- **Test and configure**, which reads the player's state, sources, model, serial number and software version, and shows them or the error. It then sets the model and inputs to what the player reports, **replacing your own changes to them**: use it for the first setup, or to start again. If the test fails, nothing is replaced. It never turns the player on or changes it. The page also tests each receiver when it opens; that only fills in a model or inputs that are empty.
- **Inputs**: a name and a source each, in the order HomeKit shows them. **Test and configure** adds the player's visible sources, with the names set in the Linn app. Sources that are not in the list are shown in green, to add with one click, including those hidden in the Linn app. Keep the sources the player switches to by itself, such as Spotify, Net Aux (AirPlay), Songcast and Roon: it can switch to them even if they are hidden or not in the list, and HomeKit then has no input to show.
- **Advanced**: LPEC port, model, response timeout, and how long the player may be unreachable before HomeKit shows No Response.

Save with the settings window's Save button, then restart Homebridge for the plugin to use the changes.

In the Homebridge config, the settings are stored as:

```json
{
    "platform": "LinnDSM",
    "name": "Linn DSM",
    "receivers": [
        {
            "name": "Living Room Linn",
            "host": "192.0.2.40",
            "inputs": [
                { "name": "Television", "source": "TOSLINK" },
                { "name": "AirPlay", "source": "Net Aux" },
                { "name": "Radio", "source": "Radio" }
            ]
        }
    ]
}
```

| Option | Default | |
|---|---|---|
| `name` | `Linn <host>` | Name of the receiver in HomeKit. |
| `host` | | IP address or hostname of the player. |
| `port` | `23` | LPEC TCP port. |
| `inputs` | none | Inputs to show, each a `name` and a `source`. Set by **Test and configure**. |
| `model` | as reported | Model shown in HomeKit. Set by **Test and configure**. |
| `timeout` | `5` | Seconds to wait for the player to connect or reply. |
| `noResponseAfter` | `30` | Seconds the player may be unreachable before HomeKit shows it as No Response (0–300; 0: as soon as the connection is lost). |

A `source` is the source's system name, which stays the same when the source is renamed. Names include `Playlist`, `Radio`, `UPnP AV`, `Songcast`, `Net Aux` (AirPlay), `Spotify`, `Roon`, `Bluetooth`, `Analog`, `Phono`, `SPDIF`, `TOSLINK`, `HDMI1` and `HDMI ARC`, some with a number. `node lpec-cli.js <host> sources` lists those a player has.

### Adding the receiver to the Home app

HomeKit shows only one television or receiver per bridge, so each player is published as a separate accessory and not through the bridge. After restarting Homebridge, add it in the Home app with **Add Accessory** → **More options…**, and enter the Homebridge bridge's setup code (also shown in the log). Do this once per player.

The accessory's identity is its host and port: changing one of these makes it a new accessory, which has to be added again.

### Using the Remote

Open the Remote in Control Center, tap the device name at the top and choose the receiver. iOS shows it with a television icon.

If the receiver is not listed, check whether there is a television in the same room in the Home app. In one home, the Remote did not list the receiver while it shared a room with a television, and listed it once it was moved to another room. Give the receiver a room of its own, such as "Living Room Audio", and put both rooms in a zone to control them together with Siri.

### Accessories and controls

- **Power** (Active) puts the player in standby or takes it out. A Sneaky DSM woke in about 0.2 seconds.
- **Inputs**: choosing an input of a player in standby turns it on first. An input that the player does not have is logged when it connects. If the player is on a source that is not one of the inputs, this is logged.
- **Volume** is the number the Linn app shows, not a percentage of the maximum. More than the volume limit set on the player is set to that limit: with a limit of 80, 100% gives 80. **Check that limit**: a request for full volume is carried out up to it. In the Remote, the iPhone's volume buttons change it by one step per press. The Home app may not show volume, and whether Siri and automations can set it depends on Apple; that was not tested.
- **Startup volume and input**: when it wakes, the player can set its own startup volume and source. A Sneaky DSM did: a volume set while it was in standby was replaced when it woke. An input chosen in HomeKit is selected after that, so it is kept. For a volume at power on, change the startup volume on the player, or set the volume once it is on.
- **Mute** mutes the player.
- **Names and visibility** set in the Home app, and the model, serial number, software version and sources the player reported, are kept across restarts, in `linn-dsm/` in the Homebridge storage folder.

### Connection

| | |
|---|---|
| Connect, and each reply | 5 seconds (`timeout`) |
| Check that the connection works, and that power and input are as shown | Every 30 seconds |
| Reconnect after the connection is lost | Every 2 seconds, and every 10 seconds once HomeKit shows No Response |
| Not reachable | Shown as it was for 30 seconds (`noResponseAfter`), then **No Response** until the connection is back. Both are logged. A player that loses power is noticed at the next check, so that can take about 35 seconds longer. |
| Command from HomeKit while not connected | Connects at once. If that fails, the error is logged and HomeKit shows no response. |

### Checking the connection

`lpec-cli.js` sends single commands with the plugin's own LPEC client:

```
node lpec-cli.js 192.0.2.40 status
node lpec-cli.js 192.0.2.40 sources
node lpec-cli.js 192.0.2.40 watch
node lpec-cli.js 192.0.2.40 power on
node lpec-cli.js 192.0.2.40 source Net Aux
node lpec-cli.js 192.0.2.40 volume 25
node lpec-cli.js --debug 192.0.2.40 mute on
```

Commands: `status`, `sources`, `watch` (shows changes until stopped with Ctrl-C), `power on|off`, `volume 0-100|up|down`, `mute on|off`, `source SYSTEM_NAME`. `--debug` shows the lines sent and received.

### Files

- `index.js`: the platform; publishes a receiver accessory per configured player.
- `receiverAccessory.js`: the receiver, speaker and input services, and HomeKit handlers.
- `Lpec.js`: the LPEC client (connection, subscriptions, commands).
- `StoredSettings.js`: what is kept per receiver in the Homebridge storage folder.
- `lpec-cli.js`: command-line connection check.
- `homebridge-ui/`: the settings page (`public/`) and its server (`server.js`), which runs the read-only test.
- `config.schema.json`: the configuration schema.
