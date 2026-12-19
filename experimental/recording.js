const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Gdk = imports.gi.Gdk;

// Owns an on-demand FFmpeg screen-capture process for the experimental Record bubble.
class RecordingService {
    constructor(settings, onUpdate) {
        this._settings = settings;
        this._onUpdate = onUpdate || (() => {});
        this._process = null;
        this._manualProcess = null;
        this._previewProcess = null;
        this._saveProcess = null;
        this._previewTimer = 0;
        this._meterTimer = 0;
        this._meterPending = false;
        this._meterProcesses = new Set();
        this._stopTimeouts = new Map();
        this._destroyed = false;
        this._screens = this._readScreens();
        this._bufferDirectory = GLib.build_filenamev([GLib.get_user_cache_dir(), 'notchmon', 'record-ring']);
        this._data = {
            recording: false,
            buffering: false,
            available: Boolean(GLib.getenv('DISPLAY')) && GLib.getenv('XDG_SESSION_TYPE') !== 'wayland',
            error: '',
            screens: this._screens,
            fps: Number(settings.getValue('recording-fps')) || 30,
            selectedScreen: 0,
            previewPath: '',
            previewVersion: 0,
            micLevel: 0,
            audioLevel: 0,
        };
        try {
            this._publish();
            this._startBuffer();
            this._startMeters();
            this._startPreview();
        } catch (error) {
            this.destroy();
            throw error;
        }
    }

    start() {
        if (this._destroyed || this._manualProcess) return;
        const ffmpeg = GLib.find_program_in_path('ffmpeg');
        if (!ffmpeg || !this._data.available) {
            this._data.error = 'Screen recording requires FFmpeg and an X11 session.';
            this._publish();
            return;
        }
        const [width, height, x, y] = this._selectedScreenGeometry();
        const fps = normalizeFrameRate(this._settings.getValue('recording-fps'));
        const videoDirectory = GLib.get_user_special_dir(GLib.UserDirectory.VIDEOS) || GLib.get_home_dir();
        const outputDirectory = GLib.build_filenamev([videoDirectory, 'NotchMon']);
        GLib.mkdir_with_parents(outputDirectory, 448);
        const stamp = GLib.DateTime.new_now_local().format('%Y%m%d-%H%M%S');
        const output = GLib.build_filenamev([outputDirectory, `recording-${stamp}.mkv`]);
        const display = `${GLib.getenv('DISPLAY')}+${x},${y}`;
        try {
            this._manualProcess = Gio.Subprocess.new([
                ffmpeg, '-y', '-f', 'x11grab', '-draw_mouse', '1', '-framerate', String(fps),
                '-video_size', `${width}x${height}`, '-i', display, '-c:v', 'libx264',
                '-preset', 'ultrafast', '-crf', '28', '-threads', '2', '-pix_fmt', 'yuv420p', output,
            ], Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
            this._data.recording = true;
            this._data.output = output;
            this._data.error = '';
            this._publish();
            const process = this._manualProcess;
            process.wait_async(null, (source, result) => {
                try { source.wait_finish(result); } catch (error) { /* Stop may race with shutdown. */ }
                this._clearStopTimeout(process);
                if (this._manualProcess !== process) return;
                this._manualProcess = null;
                this._data.recording = false;
                this._publish();
            });
        } catch (error) {
            this._manualProcess = null;
            this._data.error = error.message;
            this._publish();
        }
    }

    _startBuffer() {
        if (this._destroyed || this._process) return;
        const ffmpeg = GLib.find_program_in_path('ffmpeg');
        if (!ffmpeg || !this._data.available) {
            this._data.error = 'Screen capture requires FFmpeg and an X11 session.';
            this._publish();
            return;
        }
        GLib.mkdir_with_parents(this._bufferDirectory, 448);
        this._clearBufferFiles();
        const [width, height, x, y] = this._selectedScreenGeometry();
        const fps = normalizeFrameRate(this._settings.getValue('recording-fps'));
        const display = `${GLib.getenv('DISPLAY')}+${x},${y}`;
        const pattern = GLib.build_filenamev([this._bufferDirectory, 'segment-%02d.mkv']);
        const args = [
            ffmpeg, '-y', '-f', 'x11grab', '-draw_mouse', '1',
            '-framerate', String(fps), '-video_size', `${width}x${height}`, '-i', display,
            '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
            '-crf', '32', '-threads', '2', '-pix_fmt', 'yuv420p',
            '-force_key_frames', 'expr:gte(t,n_forced*1)', '-f', 'segment',
            '-segment_time', '1', '-segment_wrap', '35', '-reset_timestamps', '1', pattern,
        ];
        try {
            this._process = Gio.Subprocess.new(args,
                Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
            this._data.buffering = true;
            this._data.error = '';
            this._publish();
            const process = this._process;
            process.wait_async(null, (source, result) => {
                try { source.wait_finish(result); } catch (error) { /* Process may stop during shutdown. */ }
                this._clearStopTimeout(process);
                if (this._process !== process) return;
                this._process = null;
                this._data.buffering = false;
                if (!this._destroyed) this._data.error = 'The rolling screen buffer stopped unexpectedly.';
                this._publish();
            });
        } catch (error) {
            this._process = null;
            this._data.error = error.message;
            this._publish();
        }
    }

    saveLast30() {
        if (this._destroyed || this._data.saving) return;
        const files = this._recentSegments();
        if (files.length < 2) {
            this._data.error = 'The 30 second buffer is still filling. Try again in a few seconds.';
            this._publish();
            return;
        }
        const ffmpeg = GLib.find_program_in_path('ffmpeg');
        if (!ffmpeg) return;
        const videoDirectory = GLib.get_user_special_dir(GLib.UserDirectory.VIDEOS) || GLib.get_home_dir();
        const outputDirectory = GLib.build_filenamev([videoDirectory, 'NotchMon']);
        GLib.mkdir_with_parents(outputDirectory, 448);
        const stamp = GLib.DateTime.new_now_local().format('%Y%m%d-%H%M%S');
        const output = GLib.build_filenamev([outputDirectory, `clip-${stamp}.mkv`]);
        const listPath = GLib.build_filenamev([this._bufferDirectory, 'concat.txt']);
        const contents = files.map(file => `file '${file.replace(/'/g, "'\\''")}'`).join('\n');
        try {
            GLib.file_set_contents(listPath, contents);
            this._data.saving = true;
            this._data.error = '';
            this._publish();
            const process = Gio.Subprocess.new([
                ffmpeg, '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
                '-c', 'copy', '-t', '30', output,
            ], Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_PIPE);
            this._saveProcess = process;
            process.wait_async(null, (source, result) => {
                let ok = false;
                try { source.wait_finish(result); ok = source.get_successful(); } catch (error) { /* Report below. */ }
                this._clearStopTimeout(process);
                if (this._saveProcess === process) this._saveProcess = null;
                if (this._destroyed) return;
                this._data.saving = false;
                this._data.output = ok ? output : '';
                this._data.error = ok ? '' : 'Could not save the recent screen clip.';
                this._publish();
            });
        } catch (error) {
            this._data.saving = false;
            this._data.error = error.message;
            this._publish();
        }
    }

    _recentSegments() {
        let enumerator;
        const files = [];
        try {
            enumerator = Gio.File.new_for_path(this._bufferDirectory).enumerate_children(
                'standard::name,time::modified', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = enumerator.next_file(null))) {
                if (!/^segment-\d+\.mkv$/.test(info.get_name())) continue;
                const path = GLib.build_filenamev([this._bufferDirectory, info.get_name()]);
                files.push({ path, modified: info.get_modification_date_time()?.to_unix() || 0 });
            }
        } catch (error) {
            return [];
        } finally {
            if (enumerator) enumerator.close(null);
        }
        return files.sort((a, b) => a.modified - b.modified).slice(-30).map(file => file.path);
    }

    _clearBufferFiles() {
        try {
            const directory = Gio.File.new_for_path(this._bufferDirectory);
            const enumerator = directory.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = enumerator.next_file(null)))
                if (info.get_name().startsWith('segment-'))
                    GLib.unlink(GLib.build_filenamev([this._bufferDirectory, info.get_name()]));
            enumerator.close(null);
        } catch (error) { /* A new cache directory starts empty. */ }
    }

    _startPreview() {
        if (this._destroyed || this._previewTimer) return;
        this._capturePreview();
        this._previewTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 5, () => {
            if (this._destroyed) { this._previewTimer = 0; return GLib.SOURCE_REMOVE; }
            this._capturePreview();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _capturePreview() {
        if (this._previewProcess || !this._data.available) return;
        const ffmpeg = GLib.find_program_in_path('ffmpeg');
        if (!ffmpeg) return;
        const [width, height, x, y] = this._selectedScreenGeometry();
        const path = GLib.build_filenamev([this._bufferDirectory, 'preview.jpg']);
        const display = `${GLib.getenv('DISPLAY')}+${x},${y}`;
        try {
            this._previewProcess = Gio.Subprocess.new([
                ffmpeg, '-y', '-loglevel', 'error', '-f', 'x11grab', '-video_size', `${width}x${height}`,
                '-i', display, '-frames:v', '1', '-vf', 'scale=320:-1', path,
            ], Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
            const process = this._previewProcess;
            process.wait_async(null, (source, result) => {
                try { source.wait_finish(result); } catch (error) { /* Preview can be unavailable temporarily. */ }
                this._clearStopTimeout(process);
                if (this._previewProcess !== process) return;
                this._previewProcess = null;
                if (source.get_successful()) {
                    this._data.previewPath = path;
                    this._data.previewVersion = Date.now();
                    this._publish();
                }
            });
        } catch (error) { /* Buffer process reports capture availability. */ }
    }

    _startMeters() {
        this._readAudioLevels();
        if (this._meterTimer) return;
        this._meterTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 3, () => {
            if (this._destroyed) { this._meterTimer = 0; return GLib.SOURCE_REMOVE; }
            this._readAudioLevels();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _readAudioLevels() {
        if (this._destroyed || this._meterPending) return;
        const pactl = GLib.find_program_in_path('pactl');
        if (!pactl) return;
        this._meterPending = true;
        let remaining = 2;
        const levels = {};
        const finishOne = (field, process, result) => {
            this._meterProcesses.delete(process);
            let level = 0;
            try {
                const [ok, stdout] = process.communicate_utf8_finish(result);
                const match = ok && stdout && stdout.match(/(\d+)%/);
                if (match) level = Number(match[1]);
            } catch (error) {
                if (!this._destroyed) global.logWarning(`NotchMon could not read ${field} level: ${error.message}`);
            }
            levels[field] = level;
            remaining--;
            if (remaining > 0) return;
            this._meterPending = false;
            if (this._destroyed) return;
            this._data.audioLevel = levels.audioLevel;
            this._data.micLevel = levels.micLevel;
            this._publish();
        };
        for (const [field, args] of [
            ['audioLevel', ['get-sink-volume', '@DEFAULT_SINK@']],
            ['micLevel', ['get-source-volume', '@DEFAULT_SOURCE@']],
        ]) {
            let process = null;
            try {
                process = Gio.Subprocess.new([pactl, ...args],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
                this._meterProcesses.add(process);
                process.communicate_utf8_async(null, null, (source, result) => finishOne(field, source, result));
            } catch (error) {
                if (process) this._meterProcesses.delete(process);
                levels[field] = 0;
                remaining--;
            }
        }
        if (remaining === 0) {
            this._meterPending = false;
            if (!this._destroyed) {
                this._data.audioLevel = levels.audioLevel;
                this._data.micLevel = levels.micLevel;
                this._publish();
            }
        }
    }

    stop() {
        if (!this._manualProcess) return;
        this._stopProcess(this._manualProcess);
    }

    // Apply a new preference for the next recording without killing the active one.
    setFrameRate(value) {
        if (this._process || this._destroyed) return;
        this._data.fps = normalizeFrameRate(value);
        this._publish();
    }

    selectScreen(index) {
        if (!this._screens.length) return;
        const selected = Math.max(0, Math.min(this._screens.length - 1, Number(index) || 0));
        this._data.selectedScreen = selected;
        this._publish();
    }

    _readScreens() {
        const display = Gdk.Display.get_default();
        if (!display) return [];
        const screens = [];
        for (let index = 0; index < display.get_n_monitors(); index++) {
            const monitor = display.get_monitor(index);
            const geometry = monitor && monitor.get_geometry();
            if (!geometry || geometry.width <= 0 || geometry.height <= 0) continue;
            // Some display backends report the same logical display more than once.
            if (screens.some(screen => screen.x === geometry.x && screen.y === geometry.y &&
                screen.width === geometry.width && screen.height === geometry.height)) continue;
            screens.push({
                index,
                name: `Screen ${index + 1}`,
                width: geometry.width,
                height: geometry.height,
                x: geometry.x,
                y: geometry.y,
            });
        }
        return screens;
    }

    _selectedScreenGeometry() {
        const display = Gdk.Display.get_default();
        const selected = Number(this._data.selectedScreen) || 0;
        const screen = this._screens[selected] || this._screens[0];
        const monitor = display && (display.get_monitor(screen ? screen.index : 0) || display.get_primary_monitor());
        const geometry = monitor && monitor.get_geometry();
        return geometry ? [geometry.width, geometry.height, geometry.x, geometry.y] : [1920, 1080, 0, 0];
    }

    _stopProcess(process) {
        this._clearStopTimeout(process);
        try {
            process.send_signal(2);
        } catch (error) {
            try { process.force_exit(); } catch (ignored) { /* Already exited. */ }
            return;
        }
        try {
            const sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1200, () => {
                this._stopTimeouts.delete(process);
                try { process.force_exit(); } catch (error) { /* Process already exited. */ }
                return GLib.SOURCE_REMOVE;
            });
            this._stopTimeouts.set(process, sourceId);
        } catch (error) {
            try { process.force_exit(); } catch (ignored) { /* Process may have exited. */ }
        }
    }

    _clearStopTimeout(process) {
        const sourceId = this._stopTimeouts.get(process);
        if (!sourceId) return;
        this._stopTimeouts.delete(process);
        try { GLib.source_remove(sourceId); } catch (error) { /* The timeout may already be running. */ }
    }

    _publish() {
        if (this._destroyed) return;
        try { this._onUpdate({ ...this._data, screens: this._screens }); } catch (error) {
            global.logError(`NotchMon recording UI update failed: ${error.stack || error.message || error}`);
        }
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        for (const sourceId of [this._previewTimer, this._meterTimer]) {
            if (!sourceId) continue;
            try { GLib.source_remove(sourceId); } catch (error) { /* Callback may already have fired. */ }
        }
        this._previewTimer = 0;
        this._meterTimer = 0;
        if (this._process) {
            this._stopProcess(this._process);
            this._process = null;
        }
        if (this._manualProcess) {
            this._stopProcess(this._manualProcess);
            this._manualProcess = null;
        }
        if (this._previewProcess) {
            this._stopProcess(this._previewProcess);
            this._previewProcess = null;
        }
        if (this._saveProcess) {
            this._stopProcess(this._saveProcess);
            this._saveProcess = null;
        }
        for (const process of this._meterProcesses) {
            try { process.force_exit(); } catch (error) { /* The short command may have exited. */ }
        }
        this._meterProcesses.clear();
        this._onUpdate = () => {};
    }
}

var RecordingServiceClass = RecordingService;

function normalizeFrameRate(value) {
    const fps = Number(value);
    return Number.isFinite(fps) ? Math.max(10, Math.min(60, Math.round(fps / 5) * 5)) : 30;
}
