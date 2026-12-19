// Adapters bridge NotchMon's calendar view to Cinnamon's built-in calendar.
const FileUtils = imports.misc.fileUtils;
const AppletManager = imports.ui.appletManager;
const GLib = imports.gi.GLib;
const St = imports.gi.St;

const CALENDAR_DIRECTORY = '/usr/share/cinnamon/applets/calendar@cinnamon.org';
const NativeCalendar = FileUtils.requireModule(
    `${CALENDAR_DIRECTORY}/calendar.js`, CALENDAR_DIRECTORY,
    { path: CALENDAR_DIRECTORY }, 'extension'
);

class CalendarSettingsAdapter {
    getValue(key) {
        return key === 'show-events';
    }

    bindWithObject(object, key, property) {
        object[property] = false;
    }
}

class EmptyEventsManager {
    connect() { return 0; }
    is_active() { return false; }
    get_colors_for_date() { return null; }
    select_date() {}
}

class NativeCalendarPanel {
    constructor(onUpdate) {
        this._onUpdate = onUpdate || (() => {});
        this._destroyed = false;
        this._calendar = null;
        this.actor = null;
        this.eventsActor = null;
        this._eventRows = null;
        this._nativeApplet = null;
        this._events = new EmptyEventsManager();
        this._settings = new CalendarSettingsAdapter();
        this._eventSignals = [];
        this._lastRenderKey = '';

        try {
            this._calendar = new NativeCalendar.Calendar(this._settings, this._events);
            this.actor = this._calendar.actor;
            this._calendar.events_enabled = false;
            this.actor.add_style_class_name('notchmon-native-calendar');

            this.eventsActor = new St.BoxLayout({
                vertical: true,
                x_expand: true,
                y_expand: true,
                style_class: 'notchmon-agenda',
            });
            this._eventsTitle = new St.Label({ text: 'AGENDA', style_class: 'notchmon-agenda-title' });
            this.eventsActor.add_child(this._eventsTitle);
            this._eventScroll = new St.ScrollView({
                x_expand: true,
                y_expand: true,
                hscrollbar_policy: St.PolicyType.NEVER,
                vscrollbar_policy: St.PolicyType.AUTOMATIC,
                style_class: 'notchmon-agenda-scroll',
            });
            this._eventRows = new St.BoxLayout({ vertical: true, x_expand: true, style_class: 'notchmon-agenda-rows' });
            this._eventScroll.add_actor(this._eventRows);
            this.eventsActor.add_child(this._eventScroll);

            this._dateSignal = this._calendar.connect('selected-date-changed', (calendar, date) => {
                try {
                    this._events.select_date(date, true);
                    this._renderEvents(true);
                    this._notifyUpdate();
                } catch (error) {
                    global.logError(`NotchMon could not update the selected calendar date: ${error.stack || error.message}`);
                }
            });
            this._appletsChangedSignal = global.settings.connect('changed::enabled-applets', () => {
                try { this._attachToCalendarApplet(true); } catch (error) {
                    global.logError(`NotchMon could not reconnect the calendar applet: ${error.stack || error.message}`);
                }
            });

            if (!this._attachToCalendarApplet(true)) {
                this._calendar._update(true);
                this._renderEvents(true);
            }
        } catch (error) {
            this.destroy();
            throw error;
        }
    }

    _notifyUpdate() {
        if (this._destroyed) return;
        try { this._onUpdate(); } catch (error) {
            global.logError(`NotchMon calendar UI update failed: ${error.stack || error.message}`);
        }
    }

    get selectedDateText() {
        if (!this._calendar) return '';
        const selected = this._calendar.getSelectedDate();
        const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        const months = [
            'January', 'February', 'March', 'April', 'May', 'June',
            'July', 'August', 'September', 'October', 'November', 'December',
        ];
        return `${weekdays[selected.getDay()]}, ${months[selected.getMonth()]} ${String(selected.getDate()).padStart(2, '0')}, ${selected.getFullYear()}`;
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        if (this._appletsChangedSignal) {
            try { global.settings.disconnect(this._appletsChangedSignal); } catch (e) { /* Settings disposed. */ }
            this._appletsChangedSignal = 0;
        }
        if (this._calendar && this._dateSignal) {
            try { this._calendar.disconnect(this._dateSignal); } catch (e) { /* Already destroyed. */ }
            this._dateSignal = 0;
        }
        this._disconnectEventSignals();
        const actor = this.actor;
        const eventsActor = this.eventsActor;
        this.actor = null;
        this.eventsActor = null;
        try { if (actor) actor.destroy(); } catch (error) {
            global.logError(`NotchMon could not destroy the calendar actor: ${error.stack || error.message}`);
        }
        try { if (eventsActor) eventsActor.destroy(); } catch (error) {
            global.logError(`NotchMon could not destroy the agenda actor: ${error.stack || error.message}`);
        }
        this._calendar = null;
        this._events = null;
        this._nativeApplet = null;
        this._eventRows = null;
        this._eventScroll = null;
        this._eventsTitle = null;
        this._onUpdate = () => {};
    }

    // Attach to the Cinnamon applet's event manager and follow its signals.
    _attachToCalendarApplet(notify = false) {
        if (this._destroyed || !this._calendar) return false;
        const applet = findCalendarApplet();
        if (!applet || !applet.events_manager) {
            if (this._nativeApplet) {
                this._detachFromCalendarApplet();
                this._renderEvents(true);
                if (notify) this._notifyUpdate();
            }
            return false;
        }
        if (applet === this._nativeApplet) return true;

        this._disconnectEventSignals();
        this._nativeApplet = applet;
        this._events = applet.events_manager;
        this._settings = applet.settings || new CalendarSettingsAdapter();

        if (this._calendar) {
            this._calendar.events_manager = this._events;
            this._calendar.settings = this._settings;
        }

        for (const signal of ['events-updated', 'events-manager-ready', 'has-calendars-changed']) {
            try {
                this._eventSignals.push([this._events, this._events.connect(signal, () => {
                    try {
                        if (!this._calendar || !this._events) return;
                        this._calendar.events_enabled = Boolean(this._events.is_active());
                        this._calendar._queue_update();
                        this._renderEvents(true);
                        this._notifyUpdate();
                    } catch (error) {
                        global.logError(`NotchMon could not process calendar events: ${error.stack || error.message}`);
                    }
                })]);
            } catch (e) {
                // Signal may not exist on older/mock event managers.
            }
        }

        if (this._calendar) {
            this._calendar.events_enabled = Boolean(this._events.is_active());
            this._events.select_date(this._calendar.getSelectedDate(), true);
            this._calendar._update(true);
        }
        this._renderEvents(true);
        if (notify) this._notifyUpdate();
        return true;
    }

    _detachFromCalendarApplet() {
        this._disconnectEventSignals();
        this._nativeApplet = null;
        this._events = new EmptyEventsManager();
        this._settings = new CalendarSettingsAdapter();
        if (this._calendar) {
            this._calendar.events_manager = this._events;
            this._calendar.settings = this._settings;
            this._calendar.events_enabled = false;
            this._calendar._queue_update();
        }
    }

    _disconnectEventSignals() {
        for (const [object, signalId] of this._eventSignals) {
            try { object.disconnect(signalId); } catch (e) { /* Cinnamon calendar may be closing. */ }
        }
        this._eventSignals = [];
    }

    // Render the selected date's agenda after startup or an event signal.
    _renderEvents(force = false) {
        if (this._destroyed || !this._eventRows || !this._calendar) return;

        const selected = this._calendar.getSelectedDate();
        const dateKey = GLib.DateTime.new_local(
            selected.getFullYear(), selected.getMonth() + 1, selected.getDate(), 0, 0, 0
        ).to_unix();
        const eventList = this._events.events_by_date && this._events.events_by_date[dateKey];
        const events = eventList ? eventList.get_event_list() : [];
        const appletEnabledInSettings = isCalendarAppletEnabled();
        const now = GLib.DateTime.new_now_local();
        const orderedEvents = events.slice().sort((a, b) => a.start.compare(b.start));
        const nextEvent = orderedEvents.find(event => event.start.compare(now) > 0) ||
            orderedEvents.find(event => event.end.compare(now) >= 0);

        const renderKey = JSON.stringify([
            dateKey,
            Boolean(this._nativeApplet),
            appletEnabledInSettings,
            Boolean(this._events && this._events.is_active()),
            eventList ? eventList.timestamp : 0,
            orderedEvents.slice(0, 8).map(event => [
                event.id,
                event.modified,
                event.summary,
                event.end.compare(now) < 0,
                event === nextEvent,
            ]),
        ]);
        if (!force && renderKey === this._lastRenderKey) return;
        this._lastRenderKey = renderKey;

        for (const child of this._eventRows.get_children()) child.destroy();

        if (events.length === 0) {
            let empty;
            if (this._nativeApplet) {
                empty = 'No events on this date';
            } else if (appletEnabledInSettings) {
                empty = 'Syncing calendar events…';
            } else {
                empty = 'Enable the Cinnamon Calendar applet to show events';
            }
            this._addEventLabel(empty, 'notchmon-agenda-empty');
            return;
        }

        for (const event of orderedEvents.slice(0, 8)) {
            const row = new St.BoxLayout({ vertical: true, x_expand: true, style_class: 'notchmon-agenda-event' });
            const isPast = event.end.compare(now) < 0;
            if (isPast) row.add_style_class_name('notchmon-agenda-event-past');
            if (event === nextEvent) row.add_style_class_name('notchmon-agenda-event-next');
            const time = event.all_day ? 'All day' : event.start.format('%H:%M');
            this._addEventLabel(time, 'notchmon-agenda-time', row);
            this._addEventLabel(event.summary || 'Untitled event', 'notchmon-agenda-summary', row);
            this._eventRows.add_child(row);
        }
    }

    _addEventLabel(text, styleClass, parent = this._eventRows) {
        const label = new St.Label({ text: String(text || ''), style_class: styleClass });
        label.clutter_text.line_wrap = true;
        parent.add_child(label);
        return label;
    }
}

function isCalendarAppletEnabled() {
    try {
        const definitions = global.settings.get_strv('enabled-applets');
        return definitions.some(def => def.split(':').includes('calendar@cinnamon.org'));
    } catch (e) {
        return false;
    }
}

function findCalendarApplet() {
    try {
        if (typeof AppletManager.getRunningInstancesForUuid === 'function') {
            const running = AppletManager.getRunningInstancesForUuid('calendar@cinnamon.org') || [];
            const match = running.find(applet => applet && applet.events_manager);
            if (match) return match;
        }
        if (Array.isArray(AppletManager.definitions)) {
            for (const def of AppletManager.definitions) {
                if (def && def.real_uuid === 'calendar@cinnamon.org' && def.applet && def.applet.events_manager) {
                    return def.applet;
                }
            }
        }
        const definitions = global.settings.get_strv('enabled-applets');
        for (const definition of definitions) {
            const fields = definition.split(':');
            const uuidIndex = fields.indexOf('calendar@cinnamon.org');
            if (uuidIndex < 0) continue;
            const instanceId = fields[uuidIndex + 1];
            const applet = AppletManager.get_object_for_uuid(
                'calendar@cinnamon.org', instanceId || 'calendar@cinnamon.org'
            );
            if (applet && applet.events_manager) return applet;
        }
    } catch (e) {
        global.logError(`NotchMon could not find Cinnamon's calendar applet: ${e.message}`);
    }
    return null;
}

var NativeCalendarPanelClass = NativeCalendarPanel;
