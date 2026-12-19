// Cinnamon actor and timer APIs used by the countdown and Pomodoro panel.
const St = imports.gi.St;
const GObject = imports.gi.GObject;
const GLib = imports.gi.GLib;
const Clutter = imports.gi.Clutter;
const Pango = imports.gi.Pango;
const Main = imports.ui.main;

const TIMER_DEFAULT_SECONDS = 5 * 60;
const POMODORO_FOCUS_SECONDS = 25 * 60;
const POMODORO_BREAK_SECONDS = 5 * 60;
const POMODORO_LONG_BREAK_SECONDS = 15 * 60;

var TimerBubble = GObject.registerClass(
class TimerBubble extends St.Widget {
    constructor() {
        super({
            reactive: true,
            track_hover: true,
            can_focus: false,
            layout_manager: new Clutter.BinLayout(),
            style_class: 'notchmon-timer-bubble',
        });

        this._destroyed = false;
        this._mode = 'timer';
        this._phase = 'Focus';
        this._durationSeconds = TIMER_DEFAULT_SECONDS;
        this._remainingSeconds = TIMER_DEFAULT_SECONDS;
        this._completedFocusSessions = 0;
        this._endTime = 0;
        this._tickSource = 0;
        this._stateChangedHandler = () => {};
        this._durations = { timer: TIMER_DEFAULT_SECONDS, focus: POMODORO_FOCUS_SECONDS,
            shortBreak: POMODORO_BREAK_SECONDS, longBreak: POMODORO_LONG_BREAK_SECONDS };

        const content = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_expand: true,
            style_class: 'notchmon-timer-content',
        });
        this.add_child(content);

        const modeRow = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style_class: 'notchmon-timer-mode-row',
        });
        this._timerModeButton = new St.Button({
            label: 'Timer',
            x_expand: true,
            can_focus: true,
            style_class: 'notchmon-timer-mode-button',
        });
        this._pomodoroModeButton = new St.Button({
            label: 'Pomodoro',
            x_expand: true,
            can_focus: true,
            style_class: 'notchmon-timer-mode-button',
        });
        this._timerModeButton.connect('clicked', () => this._selectMode('timer'));
        this._pomodoroModeButton.connect('clicked', () => this._selectMode('pomodoro'));
        modeRow.add_child(this._timerModeButton);
        modeRow.add_child(this._pomodoroModeButton);
        content.add_child(modeRow);

        const timeRow = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            y_expand: true,
            y_align: St.Align.MIDDLE,
            style_class: 'notchmon-timer-time-row',
        });
        this._decreaseButton = this._createButton('-', 'notchmon-timer-adjust');
        this._decreaseButton.y_expand = true;
        this._decreaseButton.connect('clicked', () => this._adjustTimer(-60));
        this._timeLabel = new St.Label({
            text: this._formatTime(this._remainingSeconds),
            x_expand: true,
            y_expand: true,
            y_align: St.Align.MIDDLE,
            style_class: 'notchmon-timer-time',
        });
        this._increaseButton = this._createButton('+', 'notchmon-timer-adjust');
        this._increaseButton.y_expand = true;
        this._increaseButton.connect('clicked', () => this._adjustTimer(60));
        this._startButton = this._createButton('Start', 'notchmon-timer-action');
        this._startButton.connect('clicked', () => this._toggleRunning());
        this._resetButton = this._createButton('Reset', 'notchmon-timer-action');
        this._resetButton.connect('clicked', () => this._reset());
        timeRow.add_child(this._decreaseButton);
        timeRow.add_child(this._timeLabel);
        timeRow.add_child(this._increaseButton);
        content.add_child(timeRow);

        this._startButton.x_expand = true;
        this._startButton.y_expand = true;
        this._resetButton.x_expand = true;
        this._resetButton.y_expand = true;
        content.add_child(this._startButton);
        content.add_child(this._resetButton);

        this._updateModeButtons();
        this._updateControls();
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        this._stopTicking();
        this._stateChangedHandler = () => {};
        super.destroy();
    }

    setStateChangedHandler(handler) {
        this._stateChangedHandler = handler || (() => {});
        this._notifyStateChanged();
    }

    _notifyStateChanged() {
        if (this._destroyed) return;
        try { this._stateChangedHandler(); } catch (error) {
            global.logError(`NotchMon timer UI update failed: ${error.stack || error.message}`);
        }
    }

    setDurations(minutes = {}) {
        this._durations = {
            timer: Math.max(60, Number(minutes.timer) * 60 || TIMER_DEFAULT_SECONDS),
            focus: Math.max(60, Number(minutes.focus) * 60 || POMODORO_FOCUS_SECONDS),
            shortBreak: Math.max(60, Number(minutes.shortBreak) * 60 || POMODORO_BREAK_SECONDS),
            longBreak: Math.max(60, Number(minutes.longBreak) * 60 || POMODORO_LONG_BREAK_SECONDS),
        };
        if (!this._tickSource) this._reset();
    }

    getSummaryText() {
        return this._mode === 'pomodoro'
            ? `${this._phase} ${this._formatTime(this._remainingSeconds)}`
            : this._formatTime(this._remainingSeconds);
    }

    get isRunning() {
        return this._tickSource !== 0;
    }

    getCompactText() {
        return this._formatTime(this._remainingSeconds);
    }

    _createButton(label, styleClass) {
        return new St.Button({
            label,
            can_focus: true,
            style_class: styleClass,
        });
    }

    // Mode selection, countdown controls, Pomodoro phases, and tick scheduling.
    _selectMode(mode) {
        if (this._mode === mode) return;
        this._stopTicking();
        this._mode = mode;
        this._phase = 'Focus';
        this._completedFocusSessions = 0;
        this._durationSeconds = mode === 'pomodoro' ? this._durations.focus : this._durations.timer;
        this._remainingSeconds = this._durationSeconds;
        this._updateModeButtons();
        this._updateControls();
    }

    _updateModeButtons() {
        this._timerModeButton.set_style_class_name(
            `notchmon-timer-mode-button${this._mode === 'timer' ? ' notchmon-timer-mode-active' : ''}`
        );
        this._pomodoroModeButton.set_style_class_name(
            `notchmon-timer-mode-button${this._mode === 'pomodoro' ? ' notchmon-timer-mode-active' : ''}`
        );
        this._decreaseButton.visible = this._mode === 'timer';
        this._increaseButton.visible = this._mode === 'timer';
    }

    _adjustTimer(delta) {
        if (this._mode !== 'timer') return;
        const next = Math.max(60, Math.min(99 * 60 * 60, this._remainingSeconds + delta));
        this._remainingSeconds = next;
        this._durationSeconds = next;
        if (this._tickSource) {
            this._endTime = GLib.get_monotonic_time() + next * GLib.USEC_PER_SEC;
        }
        this._updateControls();
    }

    _toggleRunning() {
        if (this._destroyed) return;
        if (this._tickSource) {
            this._remainingSeconds = Math.max(
                0,
                Math.ceil((this._endTime - GLib.get_monotonic_time()) / GLib.USEC_PER_SEC)
            );
            this._stopTicking();
            this._updateControls();
            return;
        }
        if (this._remainingSeconds <= 0) this._reset();
        this._endTime = GLib.get_monotonic_time() + this._remainingSeconds * GLib.USEC_PER_SEC;
        this._tickSource = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            if (this._destroyed) {
                this._tickSource = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._remainingSeconds = Math.max(
                0,
                Math.ceil((this._endTime - GLib.get_monotonic_time()) / GLib.USEC_PER_SEC)
            );
            if (this._remainingSeconds === 0) {
                this._tickSource = 0;
                this._completeInterval();
                return GLib.SOURCE_REMOVE;
            }
            this._updateControls();
            return GLib.SOURCE_CONTINUE;
        });
        this._updateControls();
    }

    _completeInterval() {
        if (this._mode === 'timer') {
            try { Main.notify('Timer complete', 'Your countdown has finished.'); } catch (error) {
                global.logWarning(`NotchMon could not show the timer notification: ${error.message}`);
            }
            this._updateControls('Done');
            return;
        }

        if (this._phase === 'Focus') {
            this._completedFocusSessions++;
            const longBreak = this._completedFocusSessions % 4 === 0;
            this._phase = longBreak ? 'Long break' : 'Break';
            this._durationSeconds = longBreak ? this._durations.longBreak : this._durations.shortBreak;
            this._remainingSeconds = this._durationSeconds;
            try { Main.notify('Focus session complete', `${this._phase} is ready when you are.`); } catch (error) {
                global.logWarning(`NotchMon could not show the Pomodoro notification: ${error.message}`);
            }
        } else {
            this._phase = 'Focus';
            this._durationSeconds = this._durations.focus;
            this._remainingSeconds = this._durationSeconds;
            try { Main.notify('Break complete', 'Your next focus session is ready.'); } catch (error) {
                global.logWarning(`NotchMon could not show the Pomodoro notification: ${error.message}`);
            }
        }
        this._updateControls();
    }

    _reset() {
        this._stopTicking();
        if (this._mode === 'pomodoro') {
            this._phase = 'Focus';
            this._durationSeconds = this._durations.focus;
        } else {
            this._durationSeconds = Math.max(60, this._durationSeconds);
        }
        this._remainingSeconds = this._durationSeconds;
        this._completedFocusSessions = 0;
        this._updateControls();
    }

    _stopTicking() {
        if (this._tickSource) {
            try { GLib.source_remove(this._tickSource); } catch (error) {
                global.logError(`NotchMon could not stop the timer countdown: ${error.message}`);
            }
            this._tickSource = 0;
        }
    }

    _updateControls(overrideLabel = '') {
        if (this._destroyed) return;
        const phase = this._mode === 'pomodoro' ? `${this._phase} · ` : '';
        this._timeLabel.text = `${phase}${this._formatTime(this._remainingSeconds)}`;
        this._startButton.label = overrideLabel || (this._tickSource ? 'Pause' : 'Start');
        this._timeLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._notifyStateChanged();
    }

    _formatTime(seconds) {
        const total = Math.max(0, Math.floor(seconds));
        const hours = Math.floor(total / 3600);
        const minutes = Math.floor((total % 3600) / 60);
        const remainder = total % 60;
        if (hours > 0) {
            return `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
        }
        return `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
    }
});

var TimerBubbleClass = TimerBubble;
