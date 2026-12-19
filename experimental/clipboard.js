// Experimental in-memory clipboard history. Imported only when its mode opens.
const St = imports.gi.St;
const GObject = imports.gi.GObject;
const GLib = imports.gi.GLib;
const Gtk = imports.gi.Gtk;
const Gdk = imports.gi.Gdk;
const StClipboard = imports.gi.St.Clipboard.get_default();

var ClipboardHistoryPanel = GObject.registerClass(class ClipboardHistoryPanel extends St.Widget {
    _init() {
        super._init({ layout_manager: new imports.gi.Clutter.BinLayout(), x_expand: true });
        this._destroyed = false;
        this._items = [];
        this._lastText = null;
        this._textRequestPending = false;
        const display = Gdk.Display.get_default();
        if (!display) throw new Error('No GDK display is available for clipboard access');
        this._clipboard = Gtk.Clipboard.get_default(display);
        if (!this._clipboard) throw new Error('GTK could not access the system clipboard');
        this._content = new St.BoxLayout({ vertical: true, x_expand: true });
        this.add_child(this._content);
        this._render();
        this._active = false;
        this._pollSource = 0;
        this._ownerSignal = this._clipboard.connect('owner-change', () => this._captureImage());
    }

    // Poll text and watch image ownership only while the panel is active.
    setActive(active) {
        const wasActive = this._active;
        this._active = Boolean(active);
        if (this._active && !wasActive) {
            this._pollText();
            try {
                this._pollSource = GLib.timeout_add(GLib.PRIORITY_LOW, 2000, () => {
                    if (this._destroyed || !this._active) {
                        this._pollSource = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    this._pollText();
                    return GLib.SOURCE_CONTINUE;
                });
            } catch (error) {
                this._active = false;
                global.logError(`NotchMon could not start clipboard polling: ${error.message}`);
            }
        } else if (!this._active && wasActive && this._pollSource) {
            try { GLib.source_remove(this._pollSource); } catch (error) {
                global.logWarning(`NotchMon could not stop clipboard polling: ${error.message}`);
            }
            this._pollSource = 0;
        }
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        if (this._clipboard && this._ownerSignal) {
            try { this._clipboard.disconnect(this._ownerSignal); } catch (error) {}
        }
        this._ownerSignal = 0;
        if (this._pollSource) {
            try { GLib.source_remove(this._pollSource); } catch (error) {}
            this._pollSource = 0;
        }
        this._clipboard = null;
        this._items = [];
        this._lastText = null;
        this._content = null;
        super.destroy();
    }

    // Capture unique clipboard items, bound the history, and redraw its buttons.
    _pollText() {
        if (this._destroyed || this._textRequestPending) return;
        this._textRequestPending = true;
        StClipboard.get_text(imports.gi.St.ClipboardType.CLIPBOARD, (clipboard, text) => {
            this._textRequestPending = false;
            if (this._destroyed || !text || !text.trim() || text === this._lastText) return;
            this._lastText = text;
            this._add({ type: 'text', value: text, key: `text:${text}` });
        });
    }

    _captureImage() {
        if (this._destroyed || !this._active || !this._clipboard) return;
        const clipboard = this._clipboard;
        clipboard.request_image((source, pixbuf) => {
            if (this._destroyed || !pixbuf) return;
            const width = pixbuf.get_width(), height = pixbuf.get_height();
            const pixels = pixbuf.get_pixels();
            let hash = `${width}x${height}:`;
            const stride = Math.max(1, Math.floor(pixels.length / 256));
            for (let i = 0; i < pixels.length; i += stride) hash += String.fromCharCode(pixels[i]);
            this._add({ type: 'image', value: pixbuf, key: `image:${hash}` });
        });
    }

    _add(item) {
        if (this._destroyed || this._items[0]?.key === item.key || this._items.some(entry => entry.key === item.key)) return;
        this._items.unshift(item);
        this._items.length = Math.min(this._items.length, 10);
        this._render();
    }

    _render() {
        if (this._destroyed) return;
        for (const child of this._content.get_children()) child.destroy();
        if (!this._items.length) {
            this._content.add_child(new St.Label({ text: 'Copy text or an image to start your history.', style_class: 'notchmon-secondary-text' }));
            return;
        }
        for (const [index, item] of this._items.entries()) {
            const label = item.type === 'text'
                ? item.value.replace(/\s+/g, ' ').trim().slice(0, 72) || '(empty text)'
                : `Image ${item.value.get_width()} × ${item.value.get_height()}`;
            const button = new St.Button({ label: `${index + 1}. ${label}`, x_expand: true, can_focus: true, style_class: 'notchmon-list-button' });
            button.connect('clicked', () => {
                if (this._destroyed || !this._clipboard) return;
                if (item.type === 'text') this._clipboard.set_text(item.value, -1);
                else this._clipboard.set_image(item.value);
            });
            this._content.add_child(button);
        }
    }
});
