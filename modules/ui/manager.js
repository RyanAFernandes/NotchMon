// Coordinates the single on-screen bubble and routes mode data and actions.
const Main = imports.ui.main;
const Bubble = imports.notch;

const PAGES = ['clock', 'system', 'media', 'timer', 'monitor', 'clipboard', 'recording'];

class BubbleManager {
    constructor(options = {}) {
        this._destroyed = false;
        this._monitorSignal = 0;
        this._hideMode = options.hideMode || 'never';
        this._geometry = options.geometry || {};
        this._pageAvailability = Object.fromEntries(
            PAGES.map(page => [page, options.pageAvailability?.[page] !== false])
        );
        const requestedPage = options.activePage;
        this._activePage = requestedPage && this._pageAvailability[requestedPage]
            ? requestedPage
            : PAGES.find(page => this._pageAvailability[page]) || 'clock';
        this._pageData = Object.fromEntries(PAGES.map(page => [page, {}]));
        this._bubble = null;
        this._monitorModeHandler = null;
        this._timerDurations = null;
        this._mediaActionHandler = null;
        this._systemActionHandler = null;
        this._recordingActionHandler = null;

        try {
            this._createBubble();
            try {
                this._monitorSignal = Main.layoutManager.connect('monitors-changed', () => this._positionBubble());
            } catch (error) {
                global.logWarning(`NotchMon could not track monitor layout changes: ${error.message}`);
            }
        } catch (error) {
            this.destroy();
            throw error;
        }
    }

    // Build the shared actor. Mode changes update its contents instead of
    // creating more actors, which keeps the desktop scene small.
    _createBubble() {
        this._bubble = new Bubble.Bubble({
            page: this._activePage,
            hideMode: this._hideMode,
            geometry: this._geometry,
            pageAvailability: this._pageAvailability,
            pageData: this._pageData,
            onMediaAction: (action, value) => this._mediaActionHandler?.(action, value),
            onSystemAction: (action, value, id) => this._systemActionHandler?.(action, value, id),
            onRecordingAction: (action, value) => this._recordingActionHandler?.(action, value),
            onExpandedChanged: () => this._positionBubble(),
            onModeSwipe: direction => this.cyclePage(direction),
            onPositionChanged: () => this._positionBubble(),
        });

        let addedToChrome = false;
        try {
            if (this._timerDurations) this._bubble.setTimerDurations(this._timerDurations);
            Main.layoutManager.addChrome(this._bubble, {
                affectsStruts: false,
                affectsInputRegion: true,
            });
            addedToChrome = true;
            if (!PAGES.some(page => this._pageAvailability[page])) this._bubble.hide();
            this._raiseBubble();
            this._positionBubble();
        } catch (error) {
            if (addedToChrome) {
                try { Main.layoutManager.removeChrome(this._bubble); } catch (cleanupError) {
                    global.logError(`NotchMon could not untrack a partial bubble: ${cleanupError.message}`);
                }
            }
            try { this._bubble.destroy(); } catch (cleanupError) {
                global.logError(`NotchMon could not destroy a partial bubble: ${cleanupError.message}`);
            }
            this._bubble = null;
            throw error;
        }
    }

    _raiseBubble() {
        const parent = this._bubble?.get_parent() || Main.uiGroup;
        if (parent && typeof parent.set_child_above_sibling === 'function')
            parent.set_child_above_sibling(this._bubble, null);
    }

    _positionBubble() {
        if (this._destroyed) return;
        try {
            const monitor = Main.layoutManager.primaryMonitor;
            if (!monitor || !this._bubble) return;
            this._bubble.setPosition(
                monitor.x + Math.round((monitor.width - this._bubble.width) / 2),
                monitor.y
            );
            this._raiseBubble();
        } catch (error) {
            global.logError(`NotchMon could not position the notch: ${error.stack || error.message}`);
        }
    }

    // Page navigation, enabled-page filtering, and service activation callbacks.
    setPage(page) {
        if (this._destroyed || !PAGES.includes(page) || !this._pageAvailability[page])
            return false;
        try {
            this._activePage = page;
            this._bubble.setPage(page);
            this._notifyMonitorMode(page === 'monitor');
            this._positionBubble();
            return true;
        } catch (error) {
            global.logError(`NotchMon could not switch to ${page}: ${error.stack || error.message}`);
            return false;
        }
    }

    cyclePage(direction) {
        const availablePages = PAGES.filter(page => this._pageAvailability[page]);
        if (availablePages.length < 2) return false;
        const currentIndex = Math.max(0, availablePages.indexOf(this._activePage));
        const nextIndex = (currentIndex + direction + availablePages.length) % availablePages.length;
        return this.setPage(availablePages[nextIndex]);
    }

    setPageAvailability(page, available) {
        if (this._destroyed) return;
        if (!PAGES.includes(page)) return;
        this._pageAvailability[page] = Boolean(available);
        this._bubble.setPageAvailability(page, available);
        const nextPage = PAGES.find(candidate => this._pageAvailability[candidate]);
        if (!nextPage) {
            this._bubble.hide();
            return;
        }
        if (this._activePage === page && !available) this.setPage(nextPage);
        else this._bubble.setHideMode(this._hideMode);
    }

    updatePage(page, data) {
        if (this._destroyed || !PAGES.includes(page)) return;
        this._pageData[page] = data || {};
        try { this._bubble?.updatePage(page, this._pageData[page]); } catch (error) {
            global.logError(`NotchMon could not update ${page} page: ${error.stack || error.message}`);
        }
    }

    // Settings updates and action handlers passed from the extension service.
    setMonitorModeHandler(handler) {
        this._monitorModeHandler = handler;
        if (this._monitorModeHandler)
            this._notifyMonitorMode(this._activePage === 'monitor');
    }

    _notifyMonitorMode(active) {
        if (!this._monitorModeHandler || this._destroyed) return;
        try { this._monitorModeHandler(active); } catch (error) {
            global.logError(`NotchMon could not update monitor mode: ${error.stack || error.message}`);
        }
    }

    setTimerDurations(durations) {
        this._timerDurations = durations;
        this._bubble?.setTimerDurations(durations);
    }

    setMediaActionHandler(handler) {
        this._mediaActionHandler = handler;
    }

    setSystemActionHandler(handler) {
        this._systemActionHandler = handler;
    }

    setRecordingActionHandler(handler) {
        this._recordingActionHandler = handler;
    }

    setHideMode(mode) {
        this._hideMode = mode;
        this._bubble?.setHideMode(mode);
    }

    setGeometry(geometry) {
        this._geometry = geometry || {};
        this._bubble?.setGeometry(this._geometry);
        this._positionBubble();
    }

    toggleExpandedFromKey() {
        if (!this._bubble) return;
        this._bubble.toggleExpandedFromKey();
        this._positionBubble();
    }

    // Stop Monitor and release the one shared desktop actor.
    destroy() {
        if (this._destroyed) return;
        if (this._monitorModeHandler) this._notifyMonitorMode(false);
        this._destroyed = true;
        this._monitorModeHandler = null;
        this._mediaActionHandler = null;
        this._systemActionHandler = null;
        this._recordingActionHandler = null;
        if (this._monitorSignal) {
            try { Main.layoutManager.disconnect(this._monitorSignal); } catch (error) {
                global.logError(`NotchMon could not disconnect monitor layout tracking: ${error.message}`);
            }
            this._monitorSignal = 0;
        }
        if (this._bubble) {
            try { Main.layoutManager.removeChrome(this._bubble); } catch (error) {
                global.logError(`NotchMon could not remove the bubble from the chrome layer: ${error.message}`);
            }
            try { this._bubble.destroy(); } catch (error) {
                global.logError(`NotchMon could not destroy the bubble: ${error.stack || error.message}`);
            }
            this._bubble = null;
        }
    }
}

var BubbleManagerClass = BubbleManager;
