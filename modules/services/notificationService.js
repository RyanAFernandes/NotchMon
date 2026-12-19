// Observe Cinnamon's message tray and expose newly received notifications.
const Main = imports.ui.main;

let notificationPatch = null;

/** Watches Cinnamon notification sources through their notify signal. */
class NotificationService {
    constructor(onUpdate) {
        this._onUpdate = onUpdate || (() => {});
        this._tray = Main.messageTray;
        this._destroyed = false;
        this._capturedInitial = new WeakSet();
        this._sourceSignals = new Map();
        this._patchState = null;

        try {
            this._patchState = this._installNotificationPatch();
            const knownSources = new Set([
                ...(this._tray._sources || []),
                ...((Main.notificationDaemon && Main.notificationDaemon._sources) || []),
                ...((this._tray._notificationQueue || []).map(notification => notification.source)),
                ...(this._tray._notification ? [this._tray._notification.source] : []),
            ]);
            for (const source of knownSources)
                this._watchSource(source);

            for (const notification of this._tray._notificationQueue || [])
                this._capture(notification.source, notification, true);
            if (this._tray._notification)
                this._capture(this._tray._notification.source, this._tray._notification, true);
        } catch (error) {
            // A throwing constructor is never assigned to the extension instance.
            // Roll back signal connections and the tray hook before propagating it.
            this.destroy();
            throw error;
        }
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;

        for (const [source, signalIds] of this._sourceSignals) {
            for (const signalId of signalIds) {
                try { source.disconnect(signalId); } catch (error) {
                    // Sources may already have been destroyed during Cinnamon shutdown.
                }
            }
        }
        this._sourceSignals.clear();

        const patch = this._patchState;
        if (patch) {
            patch.services.delete(this);
            if (patch.services.size === 0) {
                // Do not replace a method installed by another extension later.
                try {
                    if (patch.tray.add === patch.wrappedAdd) {
                        if (patch.originalOwnDescriptor)
                            Object.defineProperty(patch.tray, 'add', patch.originalOwnDescriptor);
                        else
                            delete patch.tray.add;
                    }
                } catch (error) {
                    global.logError(`NotchMon could not restore the notification source hook: ${error.message}`);
                } finally {
                    if (notificationPatch === patch)
                        notificationPatch = null;
                }
            }
        }
        this._patchState = null;
        this._tray = null;
        this._onUpdate = () => {};
    }

    // Source subscriptions and cleanup keep Cinnamon's normal notification flow.
    _watchSource(source) {
        if (this._destroyed || !source || this._sourceSignals.has(source)) return;
        const signalIds = [];
        this._sourceSignals.set(source, signalIds);
        try {
            signalIds.push(source.connect('notify', (notificationSource, notification) => {
                this._capture(notificationSource, notification, false);
            }));
            signalIds.push(source.connect('destroy', () => this._unwatchSource(source)));
        } catch (error) {
            this._unwatchSource(source);
            throw error;
        }
    }

    _unwatchSource(source) {
        const signalIds = this._sourceSignals.get(source);
        if (!signalIds) return;
        this._sourceSignals.delete(source);
        // Source.destroy() emits a custom signal rather than destroying the GObject,
        // so explicitly disconnect both handlers to release the service reference.
        for (const signalId of signalIds) {
            try { source.disconnect(signalId); } catch (error) {
                // The source is being destroyed.
            }
        }
    }

    _capture(source, notification, initial) {
        if (this._destroyed || !notification) return;
        if (initial && this._capturedInitial.has(notification)) return;
        if (initial) this._capturedInitial.add(notification);

        const title = String(notification.title || source && source.title || 'Notification');
        const highlighterText = notification._bodyUrlHighlighter &&
            notification._bodyUrlHighlighter._text;
        const body = String(
            highlighterText ||
            notification.body ||
            notification.bannerBodyText ||
            notification._bodyText ||
            ''
        );
        const item = {
            title: title.replace(/<[^>]*>/g, ''),
            body: body.replace(/<[^>]*>/g, ''),
            app: String(source && source.title || ''),
            receivedAt: Date.now(),
        };
        try {
            this._onUpdate(item);
        } catch (error) {
            // Keep UI update errors out of Cinnamon's notification dispatch path.
            global.logError(`NotchMon could not update notification history: ${error.stack || error.message}`);
        }
    }

    _installNotificationPatch() {
        const tray = this._tray;
        if (!notificationPatch || notificationPatch.tray !== tray) {
            if (!tray || typeof tray.add !== 'function')
                throw new Error('Cinnamon message tray does not expose its source registration method.');

            const patch = {
                tray,
                originalAdd: tray.add,
                originalOwnDescriptor: Object.getOwnPropertyDescriptor(tray, 'add'),
                wrappedAdd: null,
                services: new Set(),
            };
            patch.wrappedAdd = function (source) {
                const result = patch.originalAdd.apply(this, arguments);
                for (const service of Array.from(patch.services)) {
                    try { service._watchSource(source); } catch (error) {
                        global.logError(`NotchMon could not watch a notification source: ${error.stack || error.message}`);
                    }
                }
                return result;
            };

            // Source.notify() is a Cinnamon signal. Hooking source registration lets
            // us subscribe to it without replacing Source.prototype.notify globally.
            tray.add = patch.wrappedAdd;
            notificationPatch = patch;
        }

        notificationPatch.services.add(this);
        return notificationPatch;
    }
}

var NotificationServiceClass = NotificationService;
