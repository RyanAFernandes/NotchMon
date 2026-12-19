// Cinnamon keybinding registration and Clutter event capture.
const GLib = imports.gi.GLib;
const Clutter = imports.gi.Clutter;
const Main = imports.ui.main;

// Track replacement chains so overlapping instances can unwind without leaving
// a callback from an already-destroyed instance in Cinnamon's applet map.
let activeSuperPatches = new Set();

class Keybindings {
    constructor(uuid, manager) {
        this._uuid = uuid;
        this._manager = manager;
        this._registered = [];
        this._registrationTokens = new Map();
        this._superPatches = [];
        this._superRetry = 0;
        this._appletsSignal = 0;
        this._expandCallback = null;
        this._expandBinding = '';
        this._lastExpandTime = 0;
        this._lastNavigationTime = 0;
        this._modifierCaptureSignal = 0;
        this._modifierFallbackSource = 0;
        this._modifierKeyvals = [];
        this._modifierExpandPending = false;
        this._modifierNavigationTime = 0;
        this._modifierKeysDown = new Set();
        this._bindingGeneration = 0;
        this._destroyed = false;
    }

    // Register shortcuts with generation tokens so stale callbacks are ignored.
    add(name, binding, callback) {
        if (this._destroyed) return false;
        const fullName = `${this._uuid}-${name}`;
        this._manager.removeHotKey(fullName);
        this._registered = this._registered.filter(registeredName => registeredName !== fullName);

        const generation = this._bindingGeneration;
        const token = {};
        this._registrationTokens.set(fullName, token);
        const registeredCallback = isNavigationBinding(name)
            ? () => {
                if (this._destroyed || generation !== this._bindingGeneration ||
                    this._registrationTokens.get(fullName) !== token) return;
                this._lastNavigationTime = GLib.get_monotonic_time();
                callback();
            }
            : () => {
                if (!this._destroyed && generation === this._bindingGeneration &&
                    this._registrationTokens.get(fullName) === token)
                    callback();
            };
        if (!binding) {
            this._registrationTokens.delete(fullName);
            return false;
        }
        if (!this._manager.addHotKey(fullName, binding, registeredCallback)) {
            this._registrationTokens.delete(fullName);
            global.logWarning(`NotchMon could not register shortcut '${binding}' (${name}).`);
            return false;
        }
        this._registered.push(fullName);
        return true;
    }

    setExpandBinding(binding, callback) {
        if (this._destroyed) return;
        this._clearExpandBinding();
        this._expandBinding = String(binding || '').trim();
        this._expandCallback = callback || null;
        if (!this._expandBinding || !this._expandCallback) return;

        if (isSuperOnlyBinding(this._expandBinding)) {
            this._installSuperAction();
            this._appletsSignal = global.settings.connect('changed::enabled-applets', () => {
                this._scheduleSuperScan(400);
            });
            this._scheduleSuperScan(1500);
        } else if (isModifierOnlyBindingInternal(this._expandBinding)) {
            this._modifierKeyvals = modifierKeyvals(this._expandBinding);
            if (!this._modifierKeyvals.length || !global.stage) {
                global.logError(`NotchMon could not monitor the modifier-only expand shortcut: ${this._expandBinding}`);
                return;
            }
            this._modifierCaptureSignal = global.stage.connect(
                'captured-event',
                (stage, event) => this._onModifierCaptureEvent(event)
            );
        } else {
            this.add('expand', this._expandBinding, () => this._invokeExpandAction());
        }
    }

    _onModifierCaptureEvent(event) {
        if (this._destroyed) return Clutter.EVENT_PROPAGATE;
        const eventType = event.type();
        const keyval = event.get_key_symbol();
        if (eventType === Clutter.EventType.KEY_PRESS) {
            if (this._modifierKeyvals.includes(keyval)) {
                this._modifierKeysDown.add(keyval);
                if (!this._modifierExpandPending) {
                    this._modifierExpandPending = true;
                    this._modifierNavigationTime = this._lastNavigationTime;
                    this._modifierFallbackSource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
                        this._modifierFallbackSource = 0;
                        if (this._destroyed || !this._modifierExpandPending) return GLib.SOURCE_REMOVE;
                        this._modifierExpandPending = false;
                        this._modifierKeysDown.clear();
                        if (this._modifierNavigationTime === this._lastNavigationTime)
                            this._invokeExpandAction();
                        return GLib.SOURCE_REMOVE;
                    });
                }
            } else if (this._modifierExpandPending) {
                this._modifierExpandPending = false;
                this._cancelModifierFallback();
            }
        } else if (eventType === Clutter.EventType.KEY_RELEASE &&
            this._modifierKeyvals.includes(keyval)) {
            this._modifierKeysDown.delete(keyval);
            if (this._modifierKeysDown.size === 0) {
                const shouldExpand = this._modifierExpandPending &&
                    this._modifierNavigationTime === this._lastNavigationTime;
                this._modifierExpandPending = false;
                this._cancelModifierFallback();
                if (shouldExpand) this._invokeExpandAction();
            }
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _scheduleSuperScan(delay = 1500) {
        if (this._destroyed) return;
        if (this._superRetry) this._removeSource(this._superRetry);
        this._superRetry = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._superRetry = 0;
            if (!this._destroyed) this._installSuperAction();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Install and later restore a callback around Cinnamon's Super key action.
    _installSuperAction() {
        if (this._destroyed || !this._expandCallback || !isSuperOnlyBinding(this._expandBinding)) return;
        const bindings = this._manager.applet_bindings;
        const targetKeys = this._expandBinding
            .split('::')
            .map(token => token.trim().toLowerCase().replace(/_/g, '-'))
            .filter(Boolean);
        let found = false;

        if (bindings && typeof bindings.entries === 'function') {
            for (const [key, callbacks] of bindings.entries()) {
                const normalizedKey = String(key).toLowerCase().replace(/_/g, '-');
                if (!normalizedKey.includes('overlay-key')) continue;
                const matchesTarget = targetKeys.some(target =>
                    new RegExp(`(?:^|:)${escapeRegExp(target)}$`).test(normalizedKey)
                );
                if (!matchesTarget || !(callbacks instanceof Map)) continue;

                for (const [instanceId, original] of callbacks.entries()) {
                    if (instanceId === 'commitTimeoutId' || typeof original !== 'function') continue;
                    const existingPatch = this._superPatches.find(
                        patch => patch.callbacks === callbacks && patch.instanceId === instanceId
                    );
                    if (existingPatch && callbacks.get(instanceId) === existingPatch.replacement) {
                        found = true;
                        continue;
                    }

                    // A component can retain our wrapper after we are disabled.
                    // Nulling this guard releases the Keybindings instance too.
                    const guard = { callback: () => this._invokeExpandAction() };
                    const replacement = () => {
                        if (guard.callback) guard.callback();
                    };
                    const patch = { callbacks, instanceId, original, replacement, guard };
                    callbacks.set(instanceId, replacement);
                    this._superPatches.push(patch);
                    activeSuperPatches.add(patch);
                    found = true;
                }
            }
        }

        if (found) {
            this._removeFallbackExpandHotkey();
        } else {
            this.add('expand-fallback', this._expandBinding, () => this._invokeExpandAction());
        }
    }

    _invokeExpandAction() {
        if (this._destroyed) return;
        const now = GLib.get_monotonic_time();
        if (now - this._lastExpandTime < 220000) return;
        this._lastExpandTime = now;
        if (Main.overview?.visible || Main.expo?.visible || !this._expandCallback) return;
        this._expandCallback();
    }

    // Public callback used by the X11 helper when a modifier release is not
    // delivered to Clutter's captured-event handler.
    activateExpandAction() {
        this._invokeExpandAction();
    }

    _cancelModifierFallback() {
        if (!this._modifierFallbackSource) return;
        this._removeSource(this._modifierFallbackSource);
        this._modifierFallbackSource = 0;
    }

    _removeSource(sourceId) {
        try { GLib.source_remove(sourceId); } catch (error) {
            global.logWarning(`NotchMon could not remove a keybinding callback: ${error.message}`);
        }
    }

    _removeFallbackExpandHotkey() {
        const name = `${this._uuid}-expand-fallback`;
        if (!this._registered.includes(name)) return;
        this._manager.removeHotKey(name);
        this._registered = this._registered.filter(registeredName => registeredName !== name);
        this._registrationTokens.delete(name);
    }

    _restoreSuperPatches() {
        for (const patch of this._superPatches) {
            // If another NotchMon instance wrapped this replacement, make its
            // eventual restoration skip the callback owned by this instance.
            for (const laterPatch of activeSuperPatches) {
                if (laterPatch !== patch && laterPatch.callbacks === patch.callbacks &&
                    laterPatch.instanceId === patch.instanceId &&
                    laterPatch.original === patch.replacement) {
                    laterPatch.original = patch.original;
                }
            }
            if (patch.callbacks.get(patch.instanceId) === patch.replacement) {
                patch.callbacks.set(patch.instanceId, patch.original);
            }
            patch.guard.callback = null;
            activeSuperPatches.delete(patch);
        }
        this._superPatches = [];
    }

    _clearExpandBinding() {
        this._modifierExpandPending = false;
        this._modifierKeysDown.clear();
        this._cancelModifierFallback();
        if (this._modifierCaptureSignal && global.stage) {
            try { global.stage.disconnect(this._modifierCaptureSignal); } catch (e) { /* Stage disposed. */ }
            this._modifierCaptureSignal = 0;
        }
        if (this._superRetry) {
            this._removeSource(this._superRetry);
            this._superRetry = 0;
        }
        if (this._appletsSignal) {
            try { global.settings.disconnect(this._appletsSignal); } catch (e) { /* Settings disposed. */ }
            this._appletsSignal = 0;
        }
        this._restoreSuperPatches();
        for (const suffix of ['expand', 'expand-fallback']) {
            const name = `${this._uuid}-${suffix}`;
            if (this._registered.includes(name)) {
                this._manager.removeHotKey(name);
                this._registered = this._registered.filter(registeredName => registeredName !== name);
                this._registrationTokens.delete(name);
            }
        }
        this._expandCallback = null;
        this._expandBinding = '';
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        this.clear();
    }

    clear() {
        if (this._destroyed && !this._registered.length && !this._superPatches.length &&
            !this._superRetry && !this._appletsSignal && !this._modifierCaptureSignal) return;
        this._bindingGeneration++;
        this._clearExpandBinding();
        for (const name of this._registered) this._manager.removeHotKey(name);
        this._registered = [];
        this._registrationTokens.clear();
    }
}

// Parse supported modifier bindings and normalize key names.
function isSuperOnlyBinding(binding) {
    const tokens = String(binding || '')
        .split('::')
        .map(token => token.trim().toLowerCase())
        .filter(Boolean);
    return tokens.length > 0 && tokens.every(token => token === 'super_l' || token === 'super_r');
}

function isModifierOnlyBindingInternal(binding) {
    const modifiers = /^(alt|alt-l|alt-r|control|control-l|control-r|ctrl|ctrl-l|ctrl-r|shift|shift-l|shift-r|meta|meta-l|meta-r|super|super-l|super-r)$/;
    const tokens = String(binding || '').split('::').filter(token => token.trim());
    return tokens.length > 0 && tokens.every(token => {
        const key = token.trim().toLowerCase().replace(/[<>]/g, '').replace(/_/g, '-');
        return modifiers.test(key);
    });
}

function modifierKeyvals(binding) {
    const pairs = {
        alt: [Clutter.KEY_Alt_L, Clutter.KEY_Alt_R],
        control: [Clutter.KEY_Control_L, Clutter.KEY_Control_R],
        ctrl: [Clutter.KEY_Control_L, Clutter.KEY_Control_R],
        shift: [Clutter.KEY_Shift_L, Clutter.KEY_Shift_R],
        meta: [Clutter.KEY_Meta_L, Clutter.KEY_Meta_R],
        super: [Clutter.KEY_Super_L, Clutter.KEY_Super_R],
    };
    return String(binding || '').split('::').flatMap(token => {
        const key = token.trim().toLowerCase().replace(/[<>]/g, '').replace(/_/g, '-');
        const pair = pairs[key.replace(/-[lr]$/, '')];
        if (!pair) return [];
        if (key.endsWith('-l')) return [pair[0]];
        if (key.endsWith('-r')) return [pair[1]];
        return pair;
    });
}

function isNavigationBinding(name) {
    return ['previous', 'next', 'cycle-left', 'cycle-right'].includes(name);
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

var KeybindingsClass = Keybindings;
var isModifierOnlyBinding = isModifierOnlyBindingInternal;
