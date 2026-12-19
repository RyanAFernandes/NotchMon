// GObject bindings for Cinnamon and the desktop services used by System mode.
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Gtk = imports.gi.Gtk;
const NM = imports.gi.NM;
const AccountsService = imports.gi.AccountsService;
const Main = imports.ui.main;
const Util = imports.misc.util;
const GnomeSession = imports.misc.gnomeSession;
const ScreenSaver = imports.misc.screenSaver;

let XApp = null;
try {
    XApp = imports.gi.XApp;
} catch (e) {
    XApp = null;
}

// D-Bus interface descriptions and proxy wrappers for system controls.
const UPOWER_MANAGER_XML = `<node><interface name="org.freedesktop.UPower"><method name="GetDisplayDevice"><arg name="device" type="o" direction="out"/></method></interface></node>`;
const UPOWER_DEVICE_XML = `<node><interface name="org.freedesktop.UPower.Device"><property name="Percentage" type="d" access="read"/><property name="State" type="u" access="read"/><property name="IsPresent" type="b" access="read"/></interface></node>`;
const BLUEZ_OBJECT_MANAGER_XML = `<node><interface name="org.freedesktop.DBus.ObjectManager"><method name="GetManagedObjects"><arg type="a{oa{sa{sv}}}" direction="out"/></method></interface></node>`;
const BLUEZ_ADAPTER_XML = `<node><interface name="org.bluez.Adapter1"><method name="StartDiscovery"/><method name="StopDiscovery"/><property name="Discovering" type="b" access="read"/></interface></node>`;
const BLUEZ_DEVICE_XML = `<node><interface name="org.bluez.Device1"><method name="Connect"/><method name="Disconnect"/><method name="Pair"/></interface></node>`;
const DBUS_PROPERTIES_XML = `<node><interface name="org.freedesktop.DBus.Properties"><method name="Get"><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="v" direction="out"/></method><method name="Set"><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="v" direction="in"/></method><signal name="PropertiesChanged"><arg type="s"/><arg type="a{sv}"/><arg type="as"/></signal></interface></node>`;
const BRIGHTNESS_XML = `<node><interface name="org.cinnamon.SettingsDaemon.Power.Screen"><method name="GetPercentage"><arg type="u" direction="out"/></method><method name="SetPercentage"><arg type="u" direction="in"/><arg type="u" direction="out"/></method><signal name="Changed"/></interface></node>`;
const POWER_PROFILES_BUS = 'org.freedesktop.UPower.PowerProfiles';
const POWER_PROFILES_PATH = '/org/freedesktop/UPower/PowerProfiles';
const POWER_PROFILES_IFACE = 'org.freedesktop.UPower.PowerProfiles';

const UPowerManagerProxy = Gio.DBusProxy.makeProxyWrapper(UPOWER_MANAGER_XML);
const UPowerDeviceProxy = Gio.DBusProxy.makeProxyWrapper(UPOWER_DEVICE_XML);
const BluezObjectManagerProxy = Gio.DBusProxy.makeProxyWrapper(BLUEZ_OBJECT_MANAGER_XML);
const BluezAdapterProxy = Gio.DBusProxy.makeProxyWrapper(BLUEZ_ADAPTER_XML);
const BluezDeviceProxy = Gio.DBusProxy.makeProxyWrapper(BLUEZ_DEVICE_XML);
const DBusPropertiesProxy = Gio.DBusProxy.makeProxyWrapper(DBUS_PROPERTIES_XML);
const BrightnessProxy = Gio.DBusProxy.makeProxyWrapper(BRIGHTNESS_XML);

class SystemStatusService {
    constructor(onUpdate) {
        this._onUpdate = onUpdate || (() => {});
        this._destroyed = false;
        this._signals = [];
        this._audioSignals = [];
        this._networkDeviceSignals = [];
        this._xappProxySignals = new Map();
        this._xappProxies = new Map();
        this._xappMonitor = null;
        this._xappIcons = [];
        this._timeouts = new Set();
        this._lastPayload = '';

        this._batteryProxy = null;
        this._batteryPercent = null;
        this._batteryState = null;
        this._networkClient = null;
        this._bluetoothProperties = null;
        this._bluetoothAdapter = null;
        this._bluetoothDiscovering = false;
        this._bluetoothRefreshPending = false;
        this._bluetoothRefreshQueued = false;
        this._bluetoothRefreshSource = 0;
        this._bluetoothPath = '';
        this._bluetoothManager = null;
        this._bluetoothSubscriptions = [];
        this._connectedBluetooth = [];
        this._bluetoothDevices = [];
        this._wifiNetworks = [];
        this._wifiScanInFlight = false;
        this._wifiScanLastAt = 0;
        this._wifiSsid = '';
        this._brightnessProxy = null;
        this._nightLightSettings = null;
        this._mixer = null;
        this._sessionManager = null;
        this._screenSaverProxy = null;
        this._powerProfile = '';
        this._powerProfiles = [];

        this._battery = 'Battery unavailable';
        this._network = 'Wi-Fi unavailable';
        this._wifiAvailable = false;
        this._wifiEnabled = false;
        this._wifiStrength = null;
        this._bluetoothAvailable = false;
        this._bluetoothEnabled = false;
        this._nightLightAvailable = false;
        this._nightLightEnabled = false;
        this._nightLightTemperature = 2700;
        this._brightness = null;
        this._volume = null;
        this._volumeMuted = false;
        this._appVolumes = [];
        this._userName = GLib.get_user_name();
        this._accountUser = null;
        this._canSwitchUser = this._detectCanSwitchUser();

        try {
            this._loadSessionServices();
            this._loadBattery();
            this._loadUser();
            this._loadNetwork();
            this._loadBluetooth();
            this._loadBrightness();
            this._loadNightLight();
            this._loadPowerProfiles();
            this._loadAudio();
            this._loadXAppIcons();
            this._publish();
        } catch (error) {
            // Constructor failures otherwise hide the partially initialized service
            // from extension.disable(), leaving its signals and subscriptions alive.
            this.destroy();
            throw error;
        }
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        for (const sourceId of this._timeouts) {
            try { GLib.source_remove(sourceId); } catch (e) { /* Already removed. */ }
        }
        this._timeouts.clear();
        this._bluetoothRefreshSource = 0;
        this._stopBluetoothDiscovery();

        for (const [object, signalId] of this._signals) {
            try {
                if (object && signalId) object.disconnect(signalId);
            } catch (e) {
                // A Cinnamon service may already have closed during shutdown.
            }
        }
        this._signals = [];
        this._disconnectAudioSignals();
        this._disconnectNetworkDeviceSignals();
        for (const [proxy, signalId] of this._xappProxySignals.values()) {
            try { proxy.disconnect(signalId); } catch (e) { /* Proxy disposed. */ }
        }
        this._xappProxySignals.clear();
        this._xappProxies.clear();
        this._xappMonitor = null;

        for (const subscription of this._bluetoothSubscriptions) {
            try { Gio.DBus.system.signal_unsubscribe(subscription); } catch (e) { /* BlueZ may have exited. */ }
        }
        this._bluetoothSubscriptions = [];
        if (this._mixer) {
            try { this._mixer.close(); } catch (e) { /* Mixer is optional. */ }
        }
        this._batteryProxy = null;
        this._networkClient = null;
        this._bluetoothProperties = null;
        this._bluetoothAdapter = null;
        this._bluetoothManager = null;
        this._brightnessProxy = null;
        this._nightLightSettings = null;
        this._mixer = null;
        this._sessionManager = null;
        this._screenSaverProxy = null;
        this._accountUser = null;
        this._wifiNetworks = [];
        this._connectedBluetooth = [];
        this._bluetoothDevices = [];
        this._appVolumes = [];
        this._xappIcons = [];
        this._onUpdate = () => {};
    }

    // Service lifecycle and user actions dispatched from the System panel.
    control(action, value, id) {
        if (this._destroyed) return;
        try {
            if (action === 'wifi' && this._networkClient) {
                this._networkClient.wireless_set_enabled(!this._networkClient.wireless_get_enabled());
            } else if (action === 'wifi-scan') {
                this._scanWifi();
            } else if (action === 'wifi-connect') {
                this._connectWifi(String(value || ''));
            } else if (action === 'bluetooth' && this._bluetoothProperties && this._bluetoothPath) {
                this._setBluetooth(!this._bluetoothEnabled);
            } else if (action === 'bluetooth-scan') {
                this._startBluetoothDiscovery();
            } else if (action === 'bluetooth-stop-scan') {
                this._stopBluetoothDiscovery();
            } else if (action === 'bluetooth-device') {
                this._toggleBluetoothDevice(String(value || ''));
            } else if (action === 'night-light' && this._nightLightSettings) {
                this._nightLightSettings.set_boolean('night-light-enabled', !this._nightLightEnabled);
                this._nightLightEnabled = this._nightLightSettings.get_boolean('night-light-enabled');
                this._publish();
            } else if (action === 'power-profile') {
                this._setPowerProfile(String(value || ''));
            } else if (action === 'power-profile-cycle') {
                this.cyclePowerProfile();
            } else if (action === 'night-light-temperature' && this._nightLightSettings) {
                const temperature = 1000 + Math.round(Math.max(0, Math.min(1, Number(value))) * 5500);
                this._nightLightSettings.set_uint('night-light-temperature', temperature);
                this._nightLightTemperature = temperature;
                this._publish();
            } else if (action === 'brightness' && this._brightnessProxy) {
                const pct = Math.max(1, Math.min(100, Math.round(Number(value) * 100)));
                this._brightness = pct / 100;
                this._brightnessProxy.SetPercentageRemote(pct, () => {});
                this._publish();
            } else if (action === 'volume') {
                this._setStreamVolume(this._mixer && this._mixer.get_default_sink(), value);
            } else if (action === 'toggle-mute') {
                const sink = this._mixer && this._mixer.get_default_sink();
                if (sink) {
                    sink.change_is_muted(!sink.is_muted);
                    this._readAudioValues();
                    this._publish();
                }
            } else if (action === 'app-volume' && this._mixer) {
                const stream = this._mixer.lookup_stream_id(Number(id));
                this._setStreamVolume(stream, value);
            } else if (action === 'xapp-activate') {
                this._activateXAppIcon(String(id || ''), value || {});
            } else if (action === 'xapp-event') {
                this._forwardXAppEvent(String(id || ''), value || {});
            } else if (action === 'logout') {
                this._performLogout();
            } else if (action === 'switch-user') {
                this._performSwitchUser();
            }
        } catch (e) {
            global.logError(`NotchMon could not apply ${action}: ${e.message}`);
        }
    }

    // Power profiles, logout/session actions, and shared async timeouts.
    _loadPowerProfiles() {
        if (this._destroyed) return;
        Gio.DBus.system.call(POWER_PROFILES_BUS, POWER_PROFILES_PATH,
            'org.freedesktop.DBus.Properties', 'GetAll',
            new GLib.Variant('(s)', [POWER_PROFILES_IFACE]), null,
            Gio.DBusCallFlags.NONE, 3000, null, (connection, result) => {
                if (this._destroyed) return;
                try {
                    const unpack = value => value && typeof value.deep_unpack === 'function' ? value.deep_unpack() : value;
                    const properties = connection.call_finish(result).deep_unpack()[0];
                    this._powerProfile = unpack(properties.ActiveProfile);
                    this._powerProfiles = unpack(properties.Profiles).map(profile => {
                        const entries = Array.isArray(profile) ? profile : Object.entries(profile);
                        const values = Object.fromEntries(entries.map(([key, value]) => [key, unpack(value)]));
                        return { profile: values.Profile, driver: values.Driver };
                    });
                    this._publish();
                } catch (error) {
                    this._powerProfile = '';
                    this._powerProfiles = [];
                }
            });
    }

    _setPowerProfile(profile) {
        if (this._destroyed || !this._powerProfiles.some(item => item.profile === profile)) return;
        Gio.DBus.system.call(POWER_PROFILES_BUS, POWER_PROFILES_PATH,
            'org.freedesktop.DBus.Properties', 'Set',
            new GLib.Variant('(ssv)', [POWER_PROFILES_IFACE, 'ActiveProfile', new GLib.Variant('s', profile)]),
            null, Gio.DBusCallFlags.NONE, 3000, null, (connection, result) => {
                if (this._destroyed) return;
                try {
                    connection.call_finish(result);
                    this._powerProfile = profile;
                    this._publish();
                } catch (error) {
                    global.logError(`[NotchMon] Could not set power profile ${profile}: ${error.message}`);
                }
            });
    }

    cyclePowerProfile() {
        const order = ['power-saver', 'balanced', 'performance'];
        const available = order.filter(profile => this._powerProfiles.some(item => item.profile === profile));
        if (available.length < 2) return;
        const next = (available.indexOf(this._powerProfile) + 1) % available.length;
        this._setPowerProfile(available[next]);
    }

    _addTimeout(ms, callback) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timeouts.delete(id);
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            try {
                return callback();
            } catch (error) {
                global.logError(`NotchMon timed system update failed: ${error.stack || error.message || error}`);
                return GLib.SOURCE_REMOVE;
            }
        });
        this._timeouts.add(id);
        return id;
    }

    // Session services and actions
    _loadSessionServices() {
        try {
            this._sessionManager = new GnomeSession.SessionManager();
        } catch (e) {
            this._sessionManager = null;
        }
        try {
            this._screenSaverProxy = new ScreenSaver.ScreenSaverProxy();
        } catch (e) {
            this._screenSaverProxy = null;
        }
    }

    _detectCanSwitchUser() {
        try {
            const lockdown = new Gio.Settings({ schema_id: 'org.cinnamon.desktop.lockdown' });
            if (lockdown.get_boolean('disable-user-switching')) return false;
        } catch (e) {
            // Lockdown schema optional.
        }
        return Boolean(
            (GLib.getenv('XDG_SEAT_PATH') && GLib.file_test('/usr/bin/dm-tool', GLib.FileTest.EXISTS)) ||
            GLib.file_test('/usr/bin/dm-tool', GLib.FileTest.EXISTS) ||
            GLib.file_test('/usr/bin/mdmflexiserver', GLib.FileTest.EXISTS) ||
            GLib.file_test('/usr/bin/gdmflexiserver', GLib.FileTest.EXISTS)
        );
    }

    _performLogout() {
        try {
            if (this._sessionManager) {
                this._sessionManager.LogoutRemote(1);
                return;
            }
        } catch (e) {
            global.logError(`NotchMon logout failed: ${e.message}`);
        }
        if (typeof Main.showEndSessionDialog === 'function') {
            Main.showEndSessionDialog(2);
        }
    }

    _performSwitchUser() {
        try {
            if (GLib.file_test('/usr/bin/cinnamon-screensaver-command', GLib.FileTest.EXISTS)) {
                Util.spawnCommandLine('cinnamon-screensaver-command --lock');
            } else if (this._screenSaverProxy) {
                this._screenSaverProxy.LockRemote();
            }

            if (GLib.file_test('/usr/bin/dm-tool', GLib.FileTest.EXISTS)) {
                Util.spawnCommandLine('dm-tool switch-to-greeter');
            } else if (GLib.file_test('/usr/bin/mdmflexiserver', GLib.FileTest.EXISTS)) {
                Util.spawnCommandLine('mdmflexiserver');
            } else if (GLib.file_test('/usr/bin/gdmflexiserver', GLib.FileTest.EXISTS)) {
                Util.spawnCommandLine('gdmflexiserver');
            }
        } catch (e) {
            global.logError(`NotchMon switch user failed: ${e.message}`);
        }
    }

    _setStreamVolume(stream, value) {
        if (!stream || !this._mixer) return;
        const normalized = Math.max(0, Math.min(1, Number(value)));
        const max = this._mixer.get_vol_max_norm();
        stream.volume = Math.round(normalized * max);
        stream.push_volume();
        if (normalized > 0 && stream.is_muted) stream.change_is_muted(false);
        this._readAudioValues();
        this._publish();
    }

    // Battery, network, and Bluetooth state
    // Battery and account identity
    // Battery and account details.
    _loadBattery() {
        try {
            new UPowerManagerProxy(Gio.DBus.system, 'org.freedesktop.UPower', '/org/freedesktop/UPower', (proxy, error) => {
                if (this._destroyed || error) return;
                proxy.GetDisplayDeviceRemote((result, callError) => {
                    if (this._destroyed || callError || !result || !result[0]) return;
                    new UPowerDeviceProxy(Gio.DBus.system, 'org.freedesktop.UPower', result[0], (device, deviceError) => {
                        if (this._destroyed || deviceError) return;
                        this._batteryProxy = device;
                        this._signals.push([device, device.connect('g-properties-changed', () => {
                            this._updateBattery();
                            this._publish();
                        })]);
                        this._updateBattery();
                        this._publish();
                    });
                });
            });
        } catch (e) {
            global.logError(`NotchMon could not read UPower: ${e.message}`);
        }
    }

    _updateBattery() {
        const device = this._batteryProxy;
        if (!device) return;
        if (device.IsPresent === false) {
            this._battery = 'No battery';
            this._batteryPercent = null;
            this._batteryState = null;
        } else {
            const percentage = Number(device.Percentage);
            const state = Number(device.State);
            this._batteryPercent = Number.isFinite(percentage) ? percentage : null;
            this._batteryState = Number.isFinite(state) ? state : null;
            const status = state === 1 ? ' · charging' : state === 2 ? ' · on battery' : '';
            this._battery = Number.isFinite(percentage) ? `Battery ${Math.round(percentage)}%${status}` : 'Battery unavailable';
        }
    }

    _loadUser() {
        try {
            const user = AccountsService.UserManager.get_default().get_user(GLib.get_user_name());
            if (!user) return;
            this._accountUser = user;
            this._signals.push([user, user.connect('changed', () => this._updateUser())]);
            this._signals.push([user, user.connect('notify::is-loaded', () => this._updateUser())]);
            this._updateUser();
        } catch (e) {
            global.logError(`NotchMon could not read the current user: ${e.message}`);
        }
    }

    _updateUser() {
        const user = this._accountUser;
        if (!user || !user.is_loaded) return;
        const realName = String(user.get_real_name() || '').trim();
        this._userName = realName || user.get_user_name() || GLib.get_user_name();
        this._publish();
    }

    // NetworkManager and Wi-Fi
    // NetworkManager, Wi-Fi scanning, and access point controls.
    _loadNetwork() {
        try {
            NM.Client.new_async(null, (source, result) => {
                if (this._destroyed) return;
                try {
                    this._networkClient = NM.Client.new_finish(result);
                } catch (e) {
                    this._publish();
                    return;
                }
                const client = this._networkClient;
                this._wifiAvailable = true;
                for (const property of ['state', 'wireless-enabled', 'networking-enabled', 'active-connections']) {
                    this._signals.push([client, client.connect(`notify::${property}`, () => this._updateNetwork(true))]);
                }
                for (const signal of ['device-added', 'device-removed']) {
                    this._signals.push([client, client.connect(signal, () => this._updateNetwork(true))]);
                }
                this._updateNetwork(true);
            });
        } catch (e) {
            global.logError(`NotchMon could not read NetworkManager: ${e.message}`);
        }
    }

    _updateNetwork(rebindSignals = true) {
        const client = this._networkClient;
        if (!client) return;
        if (rebindSignals) this._disconnectNetworkDeviceSignals();

        let wifiDeviceAvailable = false;
        let wifiStrength = null;
        let wifiSsid = '';
        const networksByName = new Map();
        try {
            for (const device of client.get_devices() || []) {
                if (device.device_type !== NM.DeviceType.WIFI) continue;
                wifiDeviceAvailable = true;
                if (rebindSignals) {
                    this._networkDeviceSignals.push([device, device.connect('notify::active-access-point', () => this._updateNetwork(true))]);
                    this._networkDeviceSignals.push([device, device.connect('access-point-added', () => this._updateNetwork(true))]);
                    this._networkDeviceSignals.push([device, device.connect('access-point-removed', () => this._updateNetwork(true))]);
                }
                const accessPoint = device.active_access_point;
                if (accessPoint) {
                    wifiStrength = Number(accessPoint.strength);
                    const activeSsid = accessPoint.get_ssid();
                    wifiSsid = activeSsid ? NM.utils_ssid_to_utf8(activeSsid.get_data()) || '' : '';
                }
                for (const ap of device.get_access_points() || []) {
                    const ssidBytes = ap.get_ssid();
                    const name = ssidBytes ? String(NM.utils_ssid_to_utf8(ssidBytes.get_data()) || '').trim() : '';
                    if (!name) continue;
                    const entry = {
                        path: ap.get_path(),
                        name,
                        strength: Number(ap.strength) || 0,
                        secure: Boolean(ap.wpa_flags || ap.rsn_flags || (ap.flags & NM['80211ApFlags'].PRIVACY)),
                        active: Boolean(accessPoint && accessPoint.get_path() === ap.get_path()),
                    };
                    const existing = networksByName.get(name);
                    if (!existing || entry.active || (!existing.active && entry.strength > existing.strength)) {
                        networksByName.set(name, entry);
                    }
                }
            }
        } catch (e) {
            wifiDeviceAvailable = false;
        }
        this._wifiAvailable = wifiDeviceAvailable;
        this._wifiEnabled = Boolean(wifiDeviceAvailable && client.wireless_get_enabled() && client.networking_enabled);
        this._wifiStrength = Number.isFinite(wifiStrength) ? wifiStrength : null;
        this._wifiSsid = wifiSsid;
        this._wifiNetworks = Array.from(networksByName.values())
            .sort((a, b) => Number(b.active) - Number(a.active) || b.strength - a.strength)
            .slice(0, 12);
        const state = Number(client.state);
        if (!client.networking_enabled) this._network = 'Networking disabled';
        else if (state >= 70) this._network = 'Connected to the internet';
        else if (state >= 50) this._network = 'Connected to the network';
        else this._network = this._wifiEnabled ? 'No Wi-Fi connection' : 'Wi-Fi off';
        this._publish();
    }

    _disconnectNetworkDeviceSignals() {
        for (const [object, signalId] of this._networkDeviceSignals) {
            try { object.disconnect(signalId); } catch (e) { /* Network device may have disappeared. */ }
        }
        this._networkDeviceSignals = [];
    }

    _scanWifi() {
        const client = this._networkClient;
        // A driver initiated scan has been reported to freeze some systems.
        // Refresh only the NetworkManager cache; the OS manages radio scans.
        if (client) this._updateNetwork(false);
    }

    _connectWifi(accessPointPath) {
        const client = this._networkClient;
        if (!client || !accessPointPath) return;
        for (const device of client.get_devices() || []) {
            if (device.device_type !== NM.DeviceType.WIFI) continue;
            const accessPoint = (device.get_access_points() || []).find(ap => ap.get_path() === accessPointPath);
            if (!accessPoint) continue;
            const savedConnection = (client.get_connections() || []).find(connection => {
                try { return accessPoint.connection_valid(connection); } catch (e) { return false; }
            });
            if (savedConnection) {
                client.activate_connection_async(savedConnection, device, accessPointPath, null, null);
                return;
            }

            try {
                const ssidBytes = accessPoint.get_ssid();
                const ssid = ssidBytes ? NM.utils_ssid_to_utf8(ssidBytes.get_data()) : 'Wi-Fi';
                const enterpriseMask = NM['80211ApSecurityFlags'].KEY_MGMT_802_1X;
                if ((accessPoint.wpa_flags & enterpriseMask) || (accessPoint.rsn_flags & enterpriseMask)) {
                    global.log('NotchMon: configure enterprise Wi-Fi from Network Settings.');
                    return;
                }
                const connection = new NM.SimpleConnection();
                const wireless = new NM.SettingWireless();
                wireless.ssid = ssidBytes;
                connection.add_setting(wireless);
                const connectionSetting = new NM.SettingConnection({
                    id: `NotchMon · ${ssid || 'Wi-Fi'}`,
                    uuid: NM.utils_uuid_generate(),
                    type: NM.SETTING_WIRELESS_SETTING_NAME,
                    autoconnect: true,
                });
                if (client.get_permission_result(NM.ClientPermission.SETTINGS_MODIFY_SYSTEM) !== NM.ClientPermissionResult.YES) {
                    connectionSetting.add_permission('user', GLib.get_user_name(), null);
                }
                connection.add_setting(connectionSetting);

                const secure = Boolean(accessPoint.wpa_flags || accessPoint.rsn_flags);
                const privateNetwork = Boolean(accessPoint.flags & NM['80211ApFlags'].PRIVACY);
                if (secure || privateNetwork) {
                    const wirelessSecurity = new NM.SettingWirelessSecurity();
                    if (secure) {
                        wirelessSecurity.key_mgmt = 'wpa-psk';
                        wirelessSecurity.psk_flags = NM.SettingSecretFlags.AGENT_OWNED;
                    } else {
                        wirelessSecurity.key_mgmt = 'none';
                        wirelessSecurity.wep_key_flags = NM.SettingSecretFlags.AGENT_OWNED;
                    }
                    connection.add_setting(wirelessSecurity);
                }
                client.add_and_activate_connection_async(connection, device, accessPointPath, null, (source, result) => {
                    try { client.add_and_activate_connection_finish(result); }
                    catch (e) { global.logError(`NotchMon could not connect to ${ssid}: ${e.message}`); }
                });
            } catch (e) {
                global.logError(`NotchMon could not prepare the Wi-Fi connection: ${e.message}`);
            }
            return;
        }
    }

    // BlueZ adapter and device controls
    // BlueZ discovery, device state, and D-Bus object refresh.
    _loadBluetooth() {
        try {
            new BluezObjectManagerProxy(Gio.DBus.system, 'org.bluez', '/', (proxy, error) => {
                if (this._destroyed || error) return;
                this._bluetoothManager = proxy;
                this._signals.push([proxy, proxy.connect('g-signal', () => this._refreshBluetoothObjects())]);
                for (const interfaceName of ['org.bluez.Device1', 'org.bluez.Adapter1']) {
                    const subscription = Gio.DBus.system.signal_subscribe(
                        'org.bluez', 'org.freedesktop.DBus.Properties', 'PropertiesChanged', null,
                        interfaceName, Gio.DBusSignalFlags.NONE,
                        () => this._refreshBluetoothObjects()
                    );
                    this._bluetoothSubscriptions.push(subscription);
                }
                this._refreshBluetoothObjects();
            });
        } catch (e) {
            global.logError(`NotchMon could not read Bluetooth: ${e.message}`);
        }
    }

    _refreshBluetoothObjects() {
        if (!this._bluetoothManager || this._destroyed) return;
        if (this._bluetoothRefreshPending || this._bluetoothRefreshSource) {
            this._bluetoothRefreshQueued = true;
            return;
        }
        this._bluetoothRefreshPending = true;
        try {
            this._bluetoothManager.GetManagedObjectsRemote((result, callError) => {
                this._bluetoothRefreshPending = false;
                if (this._destroyed) return;
                try {
                    if (callError || !result || !result[0]) return;
                    const objects = unpack(result[0]);
                    const adapterPath = Object.keys(objects)
                        .find(path => objects[path]['org.bluez.Adapter1']) || '';
                    const connected = [];
                    const devices = [];

                    for (const path of Object.keys(objects)) {
                        const device = objects[path]['org.bluez.Device1'];
                        if (!device) continue;

                        const name = String(device.Alias || device.Name || '').trim();
                        if (!name) continue;

                        const connectedNow = Boolean(device.Connected);
                        const paired = Boolean(device.Paired);
                        const trusted = Boolean(device.Trusted);
                        const rssi = Number.isFinite(Number(device.RSSI)) ? Number(device.RSSI) : -999;
                        if (connectedNow && !connected.includes(name)) connected.push(name);
                        devices.push({ path, name, connected: connectedNow, paired, trusted, rssi });
                    }

                    devices.sort((a, b) => {
                        const rankA = a.connected ? 0 : (a.paired || a.trusted) ? 1 : 2;
                        const rankB = b.connected ? 0 : (b.paired || b.trusted) ? 1 : 2;
                        if (rankA !== rankB) return rankA - rankB;
                        if (rankA === 2 && a.rssi !== b.rssi) return b.rssi - a.rssi;
                        return a.name.localeCompare(b.name);
                    });

                    this._connectedBluetooth = connected;
                    this._bluetoothDevices = devices.slice(0, 12);

                    if (adapterPath !== this._bluetoothPath) {
                        this._bluetoothPath = adapterPath;
                        this._bluetoothProperties = null;
                        this._bluetoothAdapter = null;
                        this._bluetoothAvailable = false;
                        if (adapterPath) {
                            new DBusPropertiesProxy(Gio.DBus.system, 'org.bluez', adapterPath, (properties, propertiesError) => {
                                if (this._destroyed || propertiesError || adapterPath !== this._bluetoothPath) return;
                                this._bluetoothProperties = properties;
                                this._bluetoothAvailable = true;
                                this._signals.push([properties, properties.connect('g-signal', (proxyObject, sender, signal) => {
                                    if (signal === 'PropertiesChanged') this._readBluetooth();
                                })]);
                                this._readBluetooth();
                            });
                            new BluezAdapterProxy(Gio.DBus.system, 'org.bluez', adapterPath, (adapter, adapterError) => {
                                if (this._destroyed || adapterError || adapterPath !== this._bluetoothPath) return;
                                this._bluetoothAdapter = adapter;
                            });
                        } else {
                            this._bluetoothEnabled = false;
                            this._publish();
                        }
                    } else if (this._bluetoothProperties) {
                        this._readBluetooth();
                    } else {
                        this._publish();
                    }
                } catch (error) {
                    global.logError(`NotchMon could not update Bluetooth devices: ${error.message}`);
                } finally {
                    this._runQueuedBluetoothRefresh();
                }
            });
        } catch (error) {
            this._bluetoothRefreshPending = false;
            global.logError(`NotchMon could not request Bluetooth devices: ${error.message}`);
            this._runQueuedBluetoothRefresh();
        }
    }

    _runQueuedBluetoothRefresh() {
        if (!this._bluetoothRefreshQueued || this._destroyed || this._bluetoothRefreshSource) return;
        this._bluetoothRefreshQueued = false;
        this._bluetoothRefreshSource = this._addTimeout(200, () => {
            this._bluetoothRefreshSource = 0;
            this._refreshBluetoothObjects();
            return GLib.SOURCE_REMOVE;
        });
    }

    _readBluetooth() {
        if (!this._bluetoothProperties) return;
        this._bluetoothProperties.GetRemote('org.bluez.Adapter1', 'Powered', (result, error) => {
            if (this._destroyed || error || !result) return;
            this._bluetoothEnabled = Boolean(unpack(result[0]));
            this._publish();
        });
    }

    _setBluetooth(enabled) {
        const properties = this._bluetoothProperties;
        if (this._destroyed || !properties) return;
        const value = new GLib.Variant('b', Boolean(enabled));
        properties.SetRemote('org.bluez.Adapter1', 'Powered', value, (result, error) => {
            if (this._destroyed) return;
            if (error) global.logError(`NotchMon Bluetooth toggle failed: ${error.message}`);
            this._readBluetooth();
        });
    }

    _startBluetoothDiscovery() {
        if (!this._bluetoothAdapter || !this._bluetoothEnabled || this._bluetoothDiscovering) return;
        try {
            this._bluetoothDiscovering = true;
            this._bluetoothAdapter.StartDiscoveryRemote((res, err) => {
                if (this._destroyed) return;
                if (err) this._bluetoothDiscovering = false;
            });
            this._addTimeout(10000, () => {
                this._stopBluetoothDiscovery();
                return GLib.SOURCE_REMOVE;
            });
        } catch (e) {
            this._bluetoothDiscovering = false;
        }
    }

    _stopBluetoothDiscovery() {
        if (!this._bluetoothDiscovering || !this._bluetoothAdapter) {
            this._bluetoothDiscovering = false;
            return;
        }
        this._bluetoothDiscovering = false;
        try {
            this._bluetoothAdapter.StopDiscoveryRemote(() => {});
        } catch (e) {
            // Discovery may already be stopped.
        }
    }

    _toggleBluetoothDevice(path) {
        const device = this._bluetoothDevices.find(item => item.path === path);
        if (!device) return;
        const connect = !device.connected;
        const runAction = () => {
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            new BluezDeviceProxy(Gio.DBus.system, 'org.bluez', path, (proxy, error) => {
                if (this._destroyed || error) return;
                if (!connect) {
                    proxy.DisconnectRemote((res, callError) => {
                        if (this._destroyed) return;
                        if (callError) global.logError(`NotchMon Bluetooth disconnect failed: ${callError.message}`);
                        this._refreshBluetoothObjects();
                    });
                } else if (!device.paired) {
                    proxy.PairRemote((pairRes, pairErr) => {
                        if (this._destroyed) return;
                        if (pairErr) {
                            global.logError(`NotchMon Bluetooth pair failed: ${pairErr.message}`);
                        }
                        proxy.ConnectRemote((connRes, connErr) => {
                            if (this._destroyed) return;
                            if (connErr) global.logError(`NotchMon Bluetooth connect failed: ${connErr.message}`);
                            this._refreshBluetoothObjects();
                        });
                    });
                } else {
                    proxy.ConnectRemote((connRes, connErr) => {
                        if (this._destroyed) return;
                        if (connErr) global.logError(`NotchMon Bluetooth connect failed: ${connErr.message}`);
                        this._refreshBluetoothObjects();
                    });
                }
            });
            return GLib.SOURCE_REMOVE;
        };
        if (connect && !this._bluetoothEnabled) {
            this._setBluetooth(true);
            this._addTimeout(900, runAction);
        } else {
            runAction();
        }
    }

    // Display and audio controls
    // Brightness, Night Light, and audio
    // Display brightness, Night Light, and audio mixer state.
    _loadBrightness() {
        try {
            new BrightnessProxy(Gio.DBus.session, 'org.cinnamon.SettingsDaemon.Power.Screen', '/org/cinnamon/SettingsDaemon/Power', (proxy, error) => {
                if (this._destroyed || error) return;
                this._brightnessProxy = proxy;
                this._signals.push([proxy, proxy.connect('g-signal', () => this._readBrightness())]);
                this._readBrightness();
            });
        } catch (e) {
            global.logError(`NotchMon could not connect to brightness control: ${e.message}`);
        }
    }

    _readBrightness() {
        if (!this._brightnessProxy) return;
        this._brightnessProxy.GetPercentageRemote((result, error) => {
            if (this._destroyed || error || !result) return;
            this._brightness = Math.max(0, Math.min(1, Number(result[0]) / 100));
            this._publish();
        });
    }

    _loadNightLight() {
        try {
            this._nightLightSettings = Gio.Settings.new('org.cinnamon.settings-daemon.plugins.color');
            this._nightLightAvailable = true;
            this._readNightLight();
            this._signals.push([this._nightLightSettings, this._nightLightSettings.connect('changed::night-light-enabled', () => {
                this._readNightLight();
                this._publish();
            })]);
            this._signals.push([this._nightLightSettings, this._nightLightSettings.connect('changed::night-light-temperature', () => {
                this._readNightLight();
                this._publish();
            })]);
        } catch (e) {
            this._nightLightSettings = null;
            global.logError(`NotchMon could not read Night Light settings: ${e.message}`);
        }
    }

    _readNightLight() {
        if (!this._nightLightSettings) return;
        this._nightLightEnabled = this._nightLightSettings.get_boolean('night-light-enabled');
        this._nightLightTemperature = this._nightLightSettings.get_uint('night-light-temperature');
    }

    _loadAudio() {
        try {
            const Cvc = imports.gi.Cvc;
            this._mixer = new Cvc.MixerControl({ name: 'notchmon' });
            for (const signal of ['state-changed', 'default-sink-changed', 'stream-added', 'stream-removed']) {
                this._signals.push([this._mixer, this._mixer.connect(signal, () => this._updateAudio())]);
            }
            this._mixer.open();
        } catch (e) {
            this._mixer = null;
            global.logError(`NotchMon could not open the Cinnamon audio mixer: ${e.message}`);
        }
    }

    _updateAudio() {
        if (!this._mixer) return;
        this._disconnectAudioSignals();
        const sink = this._mixer.get_default_sink();
        if (sink) this._watchAudioObject(sink);
        try {
            for (const stream of Array.from(this._mixer.get_sink_inputs()).slice(0, 5)) {
                this._watchAudioObject(stream);
            }
        } catch (e) {
            // Older Cvc builds may not expose sink inputs.
        }
        this._readAudioValues();
        this._publish();
    }

    _readAudioValues() {
        if (!this._mixer) return;
        const max = this._mixer.get_vol_max_norm();
        const sink = this._mixer.get_default_sink();
        this._volume = sink && max ? Math.max(0, Math.min(1, sink.volume / max)) : null;
        this._volumeMuted = Boolean(sink && sink.is_muted);
        this._appVolumes = [];
        try {
            for (const stream of Array.from(this._mixer.get_sink_inputs()).slice(0, 5)) {
                this._appVolumes.push({
                    id: stream.get_id(),
                    name: stream.props.name || 'Application',
                    value: max ? Math.max(0, Math.min(1, stream.volume / max)) : 0,
                });
            }
        } catch (e) {
            // Older Cvc builds may not expose the application stream list.
        }
    }

    _watchAudioObject(object) {
        for (const property of ['volume', 'is-muted']) {
            try {
                this._audioSignals.push([object, object.connect(`notify::${property}`, () => {
                    this._readAudioValues();
                    this._publish();
                })]);
            } catch (e) {
                // Some Cvc stream types do not expose every property.
            }
        }
    }

    _disconnectAudioSignals() {
        for (const [object, signalId] of this._audioSignals) {
            try { object.disconnect(signalId); } catch (e) { /* Stream may have exited. */ }
        }
        this._audioSignals = [];
    }

    // XApp status icons
    // XApp tray icons
    // XApp tray proxy discovery and icon event forwarding.
    _loadXAppIcons() {
        if (!XApp || typeof XApp.StatusIconMonitor !== 'function') return;
        try {
            this._xappMonitor = new XApp.StatusIconMonitor();
            this._signals.push([this._xappMonitor, this._xappMonitor.connect('icon-added', (monitor, proxy) => {
                this._addXAppProxy(proxy);
                this._rebuildXAppIcons();
            })]);
            this._signals.push([this._xappMonitor, this._xappMonitor.connect('icon-removed', (monitor, proxy) => {
                this._removeXAppProxy(proxy);
                this._rebuildXAppIcons();
            })]);
            if (Main.systrayManager) {
                this._signals.push([Main.systrayManager, Main.systrayManager.connect('changed', () => {
                    this._rebuildXAppIcons();
                })]);
            }
            this._syncXAppList();
        } catch (e) {
            global.logError(`NotchMon could not monitor XApp status icons: ${e.message}`);
        }
    }

    _syncXAppList() {
        if (!this._xappMonitor) return;
        try {
            const listed = typeof this._xappMonitor.list_icons === 'function' ? this._xappMonitor.list_icons() : [];
            const activeKeys = new Set();
            for (const proxy of listed || []) {
                if (!proxy) continue;
                const key = this._xappKey(proxy);
                activeKeys.add(key);
                if (!this._xappProxies.has(key)) this._addXAppProxy(proxy);
            }
            for (const key of Array.from(this._xappProxies.keys())) {
                if (!activeKeys.has(key) && listed && listed.length > 0) {
                    const proxy = this._xappProxies.get(key);
                    this._removeXAppProxy(proxy);
                }
            }
            this._rebuildXAppIcons();
        } catch (e) {
            // list_icons may throw if session bus unavailable.
        }
    }

    _xappKey(proxy) {
        return `${proxy.get_name()}${proxy.get_object_path()}`;
    }

    _addXAppProxy(proxy) {
        if (!proxy) return;
        const key = this._xappKey(proxy);
        if (this._xappProxies.has(key)) return;
        this._xappProxies.set(key, proxy);
        const sigId = proxy.connect('g-properties-changed', () => this._rebuildXAppIcons());
        this._xappProxySignals.set(key, [proxy, sigId]);
    }

    _removeXAppProxy(proxy) {
        if (!proxy) return;
        const key = this._xappKey(proxy);
        this._xappProxies.delete(key);
        const entry = this._xappProxySignals.get(key);
        if (entry) {
            try { entry[0].disconnect(entry[1]); } catch (e) { /* Proxy disposed. */ }
            this._xappProxySignals.delete(key);
        }
    }

    _rebuildXAppIcons() {
        const icons = [];
        for (const [key, proxy] of this._xappProxies.entries()) {
            const rawName = String(proxy.name || proxy.get_name() || '').toLowerCase();
            if (proxy.visible === false) continue;
            const iconName = String(proxy.icon_name || '');
            if (!iconName) continue;
            icons.push({
                id: key,
                name: String(proxy.name || 'App').replace(/^org\.x\.StatusIcon\./i, ''),
                iconName,
                label: String(proxy.label || ''),
                tooltip: String(proxy.tooltip_text || '').replace(/<[^>]*>/g, ''),
            });
        }
        icons.sort((a, b) => {
            const aSym = a.iconName.includes('-symbolic');
            const bSym = b.iconName.includes('-symbolic');
            if (aSym !== bSym) return aSym ? 1 : -1;
            return a.name.localeCompare(b.name);
        });
        this._xappIcons = icons;
        this._publish();
    }

    _activateXAppIcon(key, info) {
        this._forwardXAppEvent(key, { ...info, phase: 'press' });
        this._forwardXAppEvent(key, { ...info, phase: 'release' });
    }

    _forwardXAppEvent(key, info) {
        const proxy = this._xappProxies.get(key);
        if (!proxy) return;
        const x = Math.round(Number(info.x) || 0);
        const y = Math.round(Number(info.y) || 0);
        const button = Number(info.button) || 1;
        const time = Number(info.time) || global.get_current_time();
        const phase = info.phase === 'release' ? 'release' : 'press';
        const method = phase === 'release' ? 'call_button_release' : 'call_button_press';
        const finish = phase === 'release' ? 'call_button_release_finish' : 'call_button_press_finish';
        try {
            proxy[method](x, y, button, time, Gtk.PositionType.TOP, null, (source, result) => {
                try { source[finish](result); }
                catch (error) {
                    global.logError(`NotchMon could not forward XApp ${phase} for button ${button}: ${error.message}`);
                }
            });
        } catch (e) {
            global.logError(`NotchMon could not forward XApp ${phase} for button ${button}: ${e.message}`);
        }
    }

    // Build and publish the current UI data snapshot.
    _publish() {
        if (this._destroyed) return;
        const payload = {
            battery: this._battery,
            batteryPercent: this._batteryPercent,
            batteryState: this._batteryState,
            userName: this._userName,
            canSwitchUser: this._canSwitchUser,
            network: this._network,
            wifiSsid: this._wifiSsid,
            wifiEnabled: this._wifiEnabled,
            wifiAvailable: this._wifiAvailable,
            wifiStrength: this._wifiStrength,
            wifiNetworks: this._wifiNetworks,
            bluetoothEnabled: this._bluetoothEnabled,
            bluetoothAvailable: this._bluetoothAvailable,
            connectedBluetooth: this._connectedBluetooth,
            bluetoothDevices: this._bluetoothDevices,
            nightLightEnabled: this._nightLightEnabled,
            nightLightAvailable: this._nightLightAvailable,
            nightLightTemperature: this._nightLightTemperature,
            brightness: this._brightness,
            brightnessAvailable: Boolean(this._brightnessProxy),
            volume: this._volume,
            volumeMuted: this._volumeMuted,
            appVolumes: this._appVolumes,
            xappIcons: this._xappIcons,
            powerProfile: this._powerProfile,
            powerProfiles: this._powerProfiles,
        };
        const encoded = JSON.stringify(payload);
        if (encoded === this._lastPayload) return;
        this._lastPayload = encoded;
        try { this._onUpdate(payload); } catch (error) {
            global.logError(`NotchMon system UI update failed: ${error.stack || error.message || error}`);
        }
    }
}

function unpack(value) {
    return value && typeof value.deep_unpack === 'function' ? unpack(value.deep_unpack())
        : value && typeof value.unpack === 'function' ? unpack(value.unpack())
        : Array.isArray(value) ? value.map(unpack)
        : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unpack(item)]))
        : value;
}

var SystemStatusServiceClass = SystemStatusService;
