// Cinnamon APIs, settings access, and shared diagnostics for the extension.
const Main = imports.ui.main;
const Settings = imports.ui.settings;
const Util = imports.misc.util;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Diagnostics = {
    log: message => global.log(`[NotchMon] ${message}`),
    error: (message, error) => global.logError(`[NotchMon] ${message}${error ? `: ${error.stack || error.message || error}` : ''}`),
};

class NotchMonExtension {
    constructor(metadata, modules) {
        this._metadata = metadata;
        this._modules = modules;
        this._settings = null;
        this._settingsSignals = [];
        this._notch = null;
        this._keybindings = null;
        this._altMonitorProcess = null;
        this._altMonitorInput = null;
        this._altMonitorCancellable = null;
        this._media = null;
        this._systemStatus = null;
        this._notifications = null;
        this._monitor = null;
        this._recording = null;
        this._systemData = {};
        this._notificationHistory = [];
        this._settingsRestartSource = 0;
        this._initializing = false;
        this._enabled = false;
    }

    // Create UI and only start services for bubbles enabled in preferences.
    enable() {
        if (this._enabled || this._initializing) {
            return;
        }
        this._initializing = true;
        try {
            Diagnostics.log('Extension initializing.');
            this._settings = new Settings.ExtensionSettings(this, this._metadata.uuid);
            this._notch = new this._modules.bubbleManager.BubbleManagerClass({
                pageAvailability: this._readPageAvailability(),
                geometry: this._readGeometry(),
                hideMode: this._settings.getValue('notch-visibility-behavior'),
            });
            this._applyTimerDurations();
            this._keybindings = new this._modules.keybindings.KeybindingsClass(
                this._metadata.uuid,
                Main.keybindingManager
            );
            this._reloadKeybindings();
            this._settingsSignals = [];
            const connectSetting = (name, callback) => {
                const signalId = this._settings.connect(name, callback);
                this._settingsSignals.push(signalId);
                return signalId;
            };
            connectSetting('changed::previous-shortcut', () => this._reloadKeybindings());
            connectSetting('changed::next-shortcut', () => this._reloadKeybindings());
            connectSetting('changed::expand-shortcut', () => this._reloadKeybindings());
            for (const page of ['clock', 'system', 'media', 'timer', 'monitor', 'clipboard', 'recording']) {
                connectSetting(`changed::notch-${page}-enabled`, () => this._restartForBubbleSettings());
            }
            connectSetting('changed::recording-fps', () => {
                if (this._recording)
                    this._recording.setFrameRate(this._settings.getValue('recording-fps'));
            });
            const monitorSettings = [
                'monitor-cpu', 'monitor-logical-processors', 'monitor-gpu',
                'monitor-ram', 'monitor-ssd', 'monitor-ethernet',
                'monitor-refresh-seconds', 'monitor-big-graph',
            ];
            for (const key of monitorSettings) {
                connectSetting(`changed::${key}`, () => {
                    if (this._monitor) this._monitor.configure(this._readMonitorOptions());
                });
            }
            for (const key of ['timer-duration-minutes', 'pomodoro-focus-minutes', 'pomodoro-break-minutes', 'pomodoro-long-break-minutes'])
                connectSetting(`changed::${key}`, () => this._applyTimerDurations());
            connectSetting('changed::notch-visibility-behavior', () => this._applyHideMode());
            connectSetting('changed::notch-border-radius', () => this._applyGeometry());
            connectSetting('changed::expanded-notch-border-radius', () => this._applyGeometry());
            connectSetting('changed::notch-size', () => this._applyGeometry());

            if (this._pageEnabled('media')) {
                this._media = new this._modules.mpris.MprisServiceClass(data => {
                    if (this._notch) this._notch.updatePage('media', data || {});
                });
            }
            this._notch.setPageAvailability('media', this._pageEnabled('media'));
            this._notch.setMediaActionHandler((action, value) => {
                if (this._media) this._media.control(action, value);
            });

            if (this._pageEnabled('system')) {
                this._systemStatus = new this._modules.systemStatus.SystemStatusServiceClass(data => {
                    if (!this._notch) return;
                    this._systemData = { ...this._systemData, ...data };
                    this._notch.updatePage('system', this._systemData);
                });
                this._notifications = new this._modules.notificationService.NotificationServiceClass(
                    item => this._addNotification(item)
                );
            }
            this._notch.setSystemActionHandler((action, value, id) => {
                if (this._systemStatus) this._systemStatus.control(action, value, id);
            });
            if (this._pageEnabled('monitor')) {
                this._monitor = new this._modules.systemMonitor.SystemMonitorServiceClass(data => {
                    if (this._notch) this._notch.updatePage('monitor', data);
                }, this._readMonitorOptions());
            }
            this._configureRecording();
            this._notch.setMonitorModeHandler(active => {
                if (!this._monitor) return;
                if (active) this._monitor.start();
                else this._monitor.stop();
            });
            this._enabled = true;
        } catch (e) {
            Diagnostics.error('Extension initialization failed', e);
            this.disable();
            throw e;
        } finally {
            this._initializing = false;
        }
    }

    // Disconnect signals and destroy every service and desktop actor.
    disable() {
        this._enabled = false;
        Diagnostics.log('Extension shutting down.');
        if (this._settingsRestartSource) {
            try { GLib.source_remove(this._settingsRestartSource); } catch (e) {
                // The idle callback may already be running during shutdown.
            }
            this._settingsRestartSource = 0;
        }
        const cleanup = (label, object, method) => {
            if (!object) {
                return;
            }
            try {
                object[method]();
            } catch (e) {
                Diagnostics.error(`Cleanup failed for ${label}`, e);
            }
        };

        this._stopAltMonitor();
        cleanup('keyboard shortcuts', this._keybindings, 'destroy');
        this._keybindings = null;
        if (this._settings) {
            for (const signalId of this._settingsSignals) {
                try {
                    this._settings.disconnect(signalId);
                } catch (e) {
                    global.logError(`NotchMon could not disconnect a setting: ${e.message}`);
                }
            }
        }
        this._settingsSignals = [];
        cleanup('notifications', this._notifications, 'destroy');
        this._notifications = null;
        cleanup('system monitor', this._monitor, 'destroy');
        this._monitor = null;
        cleanup('recording', this._recording, 'destroy');
        this._recording = null;
        cleanup('system status', this._systemStatus, 'destroy');
        this._systemStatus = null;
        this._systemData = {};
        cleanup('media controls', this._media, 'destroy');
        this._media = null;
        cleanup('notch', this._notch, 'destroy');
        this._notch = null;
        cleanup('extension settings', this._settings, 'finalize');
        this._settings = null;
        this._notificationHistory = [];
    }

    // Register navigation shortcuts and configure the modifier-only shortcut.
    _reloadKeybindings() {
        if (!this._keybindings || !this._settings || !this._notch) {
            return;
        }
        this._stopAltMonitor();
        this._keybindings.clear();
        const navigationBindings = [
            ['previous', 'previous-shortcut', '<Alt>Left', -1],
            ['next', 'next-shortcut', '<Alt>Right', 1],
        ];
        for (const [name, setting, fallback, direction] of navigationBindings) {
            const binding = shortcutOrDefault(this._settings.getValue(setting), fallback);
            const callback = () => this._notch && this._notch.cyclePage(direction);
            if (!this._keybindings.add(name, binding, callback) && binding !== fallback) {
                global.logWarning(`NotchMon could not register ${name} shortcut '${binding}'; restoring '${fallback}'.`);
                this._keybindings.add(name, fallback, callback);
            }
        }
        const expandBinding = this._settings.getValue('expand-shortcut') || 'Super_L::Super_R';
        this._keybindings.setExpandBinding(expandBinding, () => {
            if (this._notch) this._notch.toggleExpandedFromKey();
        });
        const usesAltModifier = expandBinding.split('::').some(token =>
            /^<?alt(?:[_-][lr])?>?$/i.test(token.trim())
        );
        const sessionType = String(GLib.getenv('XDG_SESSION_TYPE') || '').toLowerCase();
        const isX11 = sessionType === 'x11' ||
            (sessionType !== 'wayland' && Boolean(GLib.getenv('DISPLAY')) && !GLib.getenv('WAYLAND_DISPLAY'));
        if (isX11 && usesAltModifier &&
            this._modules.keybindings.isModifierOnlyBinding(expandBinding)) {
            this._startAltMonitor();
        }
    }

    // Watch a modifier-only Alt shortcut globally on X11, where Cinnamon may
    // consume the release event before Clutter's stage capture sees it.
    _startAltMonitor() {
        const python = GLib.find_program_in_path('python3');
        if (!python) {
            global.logWarning('NotchMon cannot monitor Alt: python3 was not found.');
            return;
        }
        const helperPath = GLib.build_filenamev([
            this._metadata.path,
            'modules',
            'helpers',
            'key-monitor.py',
        ]);
        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
            });
            this._altMonitorProcess = launcher.spawnv([python, helperPath]);
            const process = this._altMonitorProcess;
            process.wait_async(null, (source, result) => {
                try { source.wait_finish(result); } catch (error) { /* Shutdown can race with process exit. */ }
                if (this._altMonitorProcess !== process) return;
                global.logWarning('NotchMon Alt key monitor exited.');
                this._stopAltMonitor();
            });
            this._altMonitorInput = new Gio.DataInputStream({
                base_stream: process.get_stdout_pipe(),
            });
            this._altMonitorCancellable = new Gio.Cancellable();
            this._readAltMonitorOutput();
        } catch (error) {
            this._stopAltMonitor();
            global.logError(`NotchMon could not start the Alt key monitor: ${error.message}`);
        }
    }

    _readAltMonitorOutput() {
        const input = this._altMonitorInput;
        const cancellable = this._altMonitorCancellable;
        if (!input || !cancellable) return;
        input.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (stream, result) => {
            if (this._altMonitorInput !== input || this._altMonitorCancellable !== cancellable) return;
            let line;
            try {
                [line] = stream.read_line_finish_utf8(result);
            } catch (error) {
                if (!cancellable.is_cancelled())
                    global.logError(`NotchMon could not read the Alt key monitor: ${error.message}`);
                return;
            }
            if (line === null) {
                if (!cancellable.is_cancelled())
                    global.logWarning('NotchMon Alt key monitor stopped unexpectedly.');
                return;
            }
            if (line === 'READY') {
                global.log('NotchMon global Alt shortcut monitor is ready.');
            } else if (line === 'ALT' && this._keybindings) {
                this._keybindings.activateExpandAction();
            } else if (line.startsWith('ERROR ')) {
                global.logError(`NotchMon Alt key monitor failed: ${line.slice(6)}`);
            }
            this._readAltMonitorOutput();
        });
    }

    _stopAltMonitor() {
        const cancellable = this._altMonitorCancellable;
        const process = this._altMonitorProcess;
        const input = this._altMonitorInput;
        this._altMonitorInput = null;
        this._altMonitorCancellable = null;
        this._altMonitorProcess = null;
        if (cancellable) {
            try { cancellable.cancel(); } catch (error) { /* Read may have completed during shutdown. */ }
        }
        if (process) {
            try { process.force_exit(); } catch (error) { /* Process may already have exited. */ }
        }
        if (input) {
            try { input.close(null); } catch (error) { /* The stream may already be closed. */ }
        }
    }

    // Maintain the notification history shown in the System mode.
    _addNotification(item) {
        if (!item) return;
        const last = this._notificationHistory[0];
        if (last && last.title === item.title && last.body === item.body && last.app === item.app) {
            return;
        }
        this._notificationHistory.unshift(item);
        this._notificationHistory = this._notificationHistory.slice(0, 50);
        if (this._notch) {
            this._systemData.latestNotification = item;
            this._systemData.notificationHistory = this._notificationHistory;
            this._notch.updatePage('system', this._systemData);
        }
    }

    // Apply live preference changes to the existing bubble.
    _applyGeometry() {
        if (this._notch && this._settings) this._notch.setGeometry(this._readGeometry());
    }

    _applyTimerDurations() {
        if (!this._settings || !this._notch) return;
        this._notch.setTimerDurations({
            timer: this._settings.getValue('timer-duration-minutes'),
            focus: this._settings.getValue('pomodoro-focus-minutes'),
            shortBreak: this._settings.getValue('pomodoro-break-minutes'),
            longBreak: this._settings.getValue('pomodoro-long-break-minutes'),
        });
    }

    // Construct the experimental recorder only when its bubble is enabled.
    _configureRecording() {
        if (!this._settings || !this._notch) return;
        const bubbleEnabled = this._pageEnabled('recording');
        if (this._recording) {
            this._recording.destroy();
            this._recording = null;
        }
        this._notch.setPageAvailability('recording', bubbleEnabled);
        if (!bubbleEnabled) return;
        this._recording = new this._modules.recording.RecordingServiceClass(this._settings, data => {
            if (this._notch) this._notch.updatePage('recording', data);
        });
        this._notch.setRecordingActionHandler((action, value) => {
            if (!this._recording) return;
            if (action === 'clip') this._recording.saveLast30();
            else if (action === 'start') this._recording.start();
            else if (action === 'stop') this._recording.stop();
            else if (action === 'screen') this._recording.selectScreen(value);
        });
    }

    _applyHideMode() {
        if (!this._settings || !this._notch) return;
        this._notch.setHideMode(this._settings.getValue('notch-visibility-behavior'));
    }

    _readMonitorOptions() {
        const components = ['cpu', 'gpu', 'ram', 'ssd', 'ethernet'].filter(key => {
            if (key === 'cpu') {
                return this._settings.getValue('monitor-cpu') ||
                    this._settings.getValue('monitor-logical-processors');
            }
            return this._settings.getValue(`monitor-${key}`);
        });
        return {
            components,
            cpuOverall: this._settings.getValue('monitor-cpu'),
            cpuLogical: this._settings.getValue('monitor-logical-processors'),
            pinned: ['cpu', 'gpu', 'ram'],
            bigGraph: this._settings.getValue('monitor-big-graph'),
            refreshSeconds: this._settings.getValue('monitor-refresh-seconds'),
        };
    }

    _pageEnabled(page) {
        return Boolean(this._settings && this._settings.getValue(`notch-${page}-enabled`));
    }

    _readPageAvailability() {
        const availability = {};
        for (const page of ['clock', 'system', 'media', 'timer', 'monitor', 'clipboard', 'recording']) {
            availability[page] = this._pageEnabled(page);
        }
        return availability;
    }

    _restartForBubbleSettings() {
        if (this._settingsRestartSource || !this._notch) return;
        // Services and actors are only constructed for enabled pages. Rebuild
        // through Cinnamon's normal lifecycle when the user changes that set.
        this._settingsRestartSource = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._settingsRestartSource = 0;
            this.disable();
            try {
                this.enable();
            } catch (error) {
                Diagnostics.error('Extension restart after a mode setting failed', error);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _readGeometry() {
        return {
            sizeScale: this._settings.getValue('notch-size'),
            collapsedCornerRadius: this._settings.getValue('notch-border-radius'),
            expandedCornerRadius: this._settings.getValue('expanded-notch-border-radius'),
        };
    }
}

let extensionInstance = null;

function init(metadata) {
    const modulePaths = ['modules', 'modules/ui', 'modules/services', 'experimental'].map(path => `${metadata.path}/${path}`);
    for (const modulePath of modulePaths) {
        if (!imports.searchPath.includes(modulePath)) imports.searchPath.unshift(modulePath);
    }
    const modules = {
        bubbleManager: imports.manager,
        keybindings: imports.keybindings,
        mpris: imports.mpris,
        recording: imports.recording,
        systemStatus: imports.systemStatus,
        systemMonitor: imports.sys_monitor,
        notificationService: imports.notificationService,
        nativeCalendar: imports.calendar,
    };
    extensionInstance = new NotchMonExtension(metadata, modules);
    return extensionInstance;
}

function shortcutOrDefault(value, fallback) {
    if (!value) return fallback;
    return value;
}

function enable() {
    if (extensionInstance) {
        extensionInstance.enable();
    }
}

function disable() {
    if (extensionInstance) {
        extensionInstance.disable();
        extensionInstance = null;
    }
}

function configure(metadata) {
    const uuid = metadata && metadata.uuid ? metadata.uuid : 'notchmon@local';
    Util.spawnCommandLine(`cinnamon-settings extensions ${uuid}`);
}
