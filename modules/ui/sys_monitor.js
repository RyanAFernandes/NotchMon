// Linux metric readers, Cinnamon actors, and safe logging.
const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;
const St = imports.gi.St;
const GObject = imports.gi.GObject;
const Clutter = imports.gi.Clutter;
const Pango = imports.gi.Pango;
const Diagnostics = {
    log: message => global.log(`[NotchMon] ${message}`),
    error: (message, error) => global.logError(`[NotchMon] ${message}: ${error.stack || error.message || error}`),
};

class SystemMonitorService {
    constructor(onUpdate, options = {}) {
        this._onUpdate = onUpdate || (() => {});
        this._timer = 0;
        this._active = false;
        this._previousCpu = null;
        this._cpuPrevious = new Map();
        this._networkCounters = new Map();
        this._options = {
            components: options.components || ['cpu', 'gpu', 'ram', 'ssd', 'ethernet'],
            cpuOverall: options.cpuOverall !== false,
            cpuLogical: options.cpuLogical !== false,
            refreshSeconds: Number(options.refreshSeconds) || 3,
        };
        this._destroyed = false;
        this._nvidiaProcess = null;
        this._cpuName = '';
        this._driveCounters = new Map();
        this._intelPaths = new Map();
        this._data = { gpu: [] };
    }

    // Sampling only runs while the Monitor mode is selected.
    start() {
        if (this._destroyed || this._timer) return;
        this._active = true;
        Diagnostics.log('System monitor started.');
        // Reset deltas after the monitor has been hidden so the first report
        // reflects a fresh interval instead of averaging across the hidden time.
        this._previousCpu = null;
        this._cpuPrevious.clear();
        this._driveCounters.clear();
        this._networkCounters.clear();
        this._intelBusy?.clear();
        try { this._sample(); } catch (error) {
            Diagnostics.error('System monitor sampling failed', error);
        }
        if (this._destroyed) return;
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, this._options.refreshSeconds, () => {
            if (this._destroyed) { this._timer = 0; return GLib.SOURCE_REMOVE; }
            try { this._sample(); } catch (error) {
                Diagnostics.error('System monitor sampling failed', error);
                this._timer = 0;
                this._active = false;
                return GLib.SOURCE_REMOVE;
            }
            if (this._destroyed) { this._timer = 0; return GLib.SOURCE_REMOVE; }
            return GLib.SOURCE_CONTINUE;
        });
    }

    configure(options = {}) {
        if (this._destroyed) return;
        this._options = { ...this._options, ...options, components: options.components || [], refreshSeconds: Math.max(1, Number(options.refreshSeconds) || 3) };
        if (this._timer) {
            this.stop();
            this.start();
        }
    }

    stop() {
        if (this._timer) Diagnostics.log('System monitor stopped.');
        this._active = false;
        if (this._timer) {
            try { GLib.source_remove(this._timer); } catch (error) {
                global.logError(`NotchMon could not stop the system monitor timer: ${error.message}`);
            }
        }
        this._timer = 0;
        if (this._nvidiaProcess) {
            try { this._nvidiaProcess.force_exit(); } catch (error) { /* The command may have exited. */ }
            this._nvidiaProcess = null;
            this._nvidiaPending = false;
        }
        this._previousCpu = null;
        this._cpuPrevious.clear();
        this._driveCounters.clear();
        this._networkCounters.clear();
        this._intelBusy?.clear();
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        this.stop();
        if (this._nvidiaProcess) {
            try { this._nvidiaProcess.force_exit(); } catch (error) { /* The command may have exited. */ }
            this._nvidiaProcess = null;
        }
        this._onUpdate = () => {};
    }

    // Small sysfs/procfs readers and hardware metric collectors.
    _read(path) {
        try {
            const [ok, bytes] = GLib.file_get_contents(path);
            return ok ? imports.byteArray.toString(bytes).trim() : '';
        } catch (e) { return ''; }
    }

    _names(path) {
        const names = [];
        let enumerator = null;
        try {
            enumerator = Gio.File.new_for_path(path).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = enumerator.next_file(null))) names.push(info.get_name());
        } catch (e) {} finally { if (enumerator) enumerator.close(null); }
        return names;
    }

    _intelGpuUsage(card) {
        const root = `/sys/class/drm/${card}/device`;
        let paths = this._intelPaths.get(card);
        if (!paths) {
            paths = [];
            const addEngineCounters = directory => {
                for (const engine of this._names(directory)) {
                    for (const counter of ['busy', 'busy_ns']) {
                        const path = `${directory}/${engine}/${counter}`;
                        if (this._read(path)) paths.push(path);
                    }
                }
            };
            // i915 exposes flat/nested engine dirs; xe nests them under GTs.
            addEngineCounters(`${root}/engine`);
            for (const engineClass of this._names(`${root}/engine`))
                addEngineCounters(`${root}/engine/${engineClass}`);
            for (const tile of this._names(root).filter(name => /^tile\d+$/.test(name))) {
                const tilePath = `${root}/${tile}`;
                for (const gt of this._names(tilePath).filter(name => /^gt\d+$/.test(name)))
                    addEngineCounters(`${tilePath}/${gt}/engines`);
            }
            this._intelPaths.set(card, paths);
        }
        let total = 0;
        let count = 0;
        for (const path of paths) {
            // Intel i915/xe reports cumulative engine busy time in nanoseconds.
            const busy = Number(this._read(path));
            if (!Number.isFinite(busy)) continue;
            total += busy;
            count++;
        }
        if (!count) return null;
        const now = GLib.get_monotonic_time();
        const previous = this._intelBusy && this._intelBusy.get(card);
        if (!this._intelBusy) this._intelBusy = new Map();
        this._intelBusy.set(card, { total, now });
        if (!previous || now <= previous.now) return null;
        const elapsedNanoseconds = (now - previous.now) * 1000;
        return Math.max(0, Math.min(100, Math.round((total - previous.total) * 100 / elapsedNanoseconds)));
    }

    _drives() {
        const drives = [];
        for (const name of this._names('/sys/block')) {
            if (!/^(sd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(name)) continue;
            const base = `/sys/block/${name}`;
            const removable = this._read(`${base}/removable`) === '1';
            const rotational = this._read(`${base}/queue/rotational`);
            if (removable || (rotational && rotational !== '0')) continue;
            const model = this._read(`${base}/device/model`) || this._read(`${base}/device/name`) || name;
            const sectors = Number(this._read(`${base}/size`)) || 0;
            const capacity = sectors ? `${(sectors * 512 / (1024 ** 3)).toFixed(0)} GB` : '';
            const counters = this._read(`${base}/stat`).split(/\s+/).map(Number);
            const total = ((counters[2] || 0) + (counters[6] || 0)) * 512;
            const previous = this._driveCounters.get(name);
            const now = GLib.get_monotonic_time();
            const elapsedSeconds = previous ? Math.max(0.001, (now - previous.at) / GLib.USEC_PER_SEC) : 0;
            const rate = previous && elapsedSeconds > 0
                ? Math.max(0, (total - previous.total) / (1024 * 1024) / elapsedSeconds)
                : 0;
            this._driveCounters.set(name, { total, at: now });
            drives.push({ name: model.replace(/\s+/g, ' ').trim(), capacity, rate });
        }
        return drives;
    }

    _network() {
        const interfaces = [];
        for (const name of this._names('/sys/class/net')) {
            if (name === 'lo') continue;
            const base = `/sys/class/net/${name}/statistics`;
            const rx = Number(this._read(`${base}/rx_bytes`));
            const tx = Number(this._read(`${base}/tx_bytes`));
            if (!Number.isFinite(rx) || !Number.isFinite(tx)) continue;
            const previous = this._networkCounters.get(name);
            this._networkCounters.set(name, { rx, tx, at: GLib.get_monotonic_time() });
            let rate = 0;
            if (previous) {
                const elapsed = Math.max(1, (GLib.get_monotonic_time() - previous.at) / 1000000);
                rate = Math.max(0, rx - previous.rx + tx - previous.tx) / elapsed;
            }
            interfaces.push({ name, rate });
        }
        return interfaces;
    }

    _pollNvidia() {
        if (!this._active || this._nvidiaPending || !this._options.components.includes('gpu')) return;
        const executable = GLib.find_program_in_path('nvidia-smi');
        if (!executable) return;
        let process;
        try {
            process = Gio.Subprocess.new([executable, '--query-gpu=name,utilization.gpu', '--format=csv,noheader,nounits'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (error) { return; }
        this._nvidiaProcess = process;
        this._nvidiaPending = true;
        try {
            process.communicate_utf8_async(null, null, (source, result) => {
                if (this._nvidiaProcess === source) this._nvidiaProcess = null;
                this._nvidiaPending = false;
                if (this._destroyed || !this._active || !this._options.components.includes('gpu')) return;
                try {
                    const [ok, stdout] = source.communicate_utf8_finish(result);
                    if (!ok || !stdout || !source.get_successful()) return;
                    const readings = stdout.trim().split('\n').filter(Boolean).map(line => {
                        const [name, utilization] = line.split(',').map(value => value.trim());
                        return {
                            name,
                            usage: Number.isFinite(Number(utilization)) ? Number(utilization) : null,
                        };
                    });
                    const nvidiaDevices = this._data.gpu.filter(item =>
                        item.vendor === '0x10de' || String(item.model || '').toLowerCase().includes('0x10de')
                    );
                    readings.forEach((reading, index) => {
                        let gpu = nvidiaDevices[index] || null;
                        if (!gpu) {
                            gpu = { name: `GPU ${index + 1}`, vendor: '0x10de', model: reading.name, usage: null };
                            this._data.gpu.push(gpu);
                            nvidiaDevices.push(gpu);
                        }
                        gpu.model = reading.name || gpu.model;
                        gpu.usage = reading.usage;
                    });
                    try { this._onUpdate(this._data); } catch (error) {
                        Diagnostics.error('Could not update NVIDIA GPU panel', error);
                    }
                } catch (error) {
                    Diagnostics.error('Could not read NVIDIA GPU metrics', error);
                }
            });
        } catch (error) {
            this._nvidiaPending = false;
            this._nvidiaProcess = null;
            try { process.force_exit(); } catch (ignored) { /* Process may have exited. */ }
            Diagnostics.error('Could not start the NVIDIA metrics request', error);
        }
    }

    // Read enabled components and publish one metric snapshot.
    _sample() {
        const enabled = new Set(this._options.components);
        const cpuEnabled = enabled.has('cpu');
        const procStats = cpuEnabled ? this._read('/proc/stat') : '';
        const stats = procStats.match(/^cpu\s+(.+)$/m);
        const cores = [];
        let cpu = null;
        if (stats) {
            const values = stats[1].trim().split(/\s+/).map(Number);
            const idle = values[3] + (values[4] || 0);
            // Linux guest and guest_nice are already included in user/nice.
            const total = values.slice(0, 8).reduce((a, b) => a + b, 0);
            for (const line of procStats.split('\n')) {
                const match = line.match(/^(cpu\d+)\s+(.+)$/);
                if (!match) continue;
                const values = match[2].trim().split(/\s+/).map(Number);
                const idleTicks = values[3] + (values[4] || 0);
                const totalTicks = values.slice(0, 8).reduce((sum, value) => sum + value, 0);
                const previous = this._cpuPrevious.get(match[1]);
                let usage = null;
                if (previous && totalTicks > previous.total) {
                    const totalDelta = totalTicks - previous.total;
                    usage = Math.round(100 * (totalDelta - (idleTicks - previous.idle)) / totalDelta);
                }
                this._cpuPrevious.set(match[1], { total: totalTicks, idle: idleTicks });
                cores.push({ name: `Core ${Number(match[1].slice(3)) + 1}`, usage });
            }
            let deltaTotal = 0;
            if (this._previousCpu) {
                deltaTotal = total - this._previousCpu.total;
                const deltaIdle = idle - this._previousCpu.idle;
                if (deltaTotal > 0) cpu = Math.round(100 * (deltaTotal - deltaIdle) / deltaTotal);
            }
            this._previousCpu = { total, idle };
        }
        const mem = enabled.has('ram') ? this._read('/proc/meminfo') : '';
        const totalMemory = Number((mem.match(/^MemTotal:\s+(\d+)/m) || [])[1]) || 0;
        const available = Number((mem.match(/^MemAvailable:\s+(\d+)/m) || [])[1]) || 0;
        const usedMemory = Math.max(0, totalMemory - available);
        if (cpuEnabled && !this._cpuName) {
            this._cpuName = (this._read('/proc/cpuinfo').match(/^model name\s*:\s*(.+)$/m) || [])[1] || 'CPU model unavailable';
        }
        const gpu = [];
        const cards = enabled.has('gpu')
            ? this._names('/sys/class/drm').filter(name => /^card\d+$/.test(name)).sort()
            : [];
        for (let index = 0; enabled.has('gpu') && index < cards.length; index++) {
            const card = cards[index];
            const devicePath = card ? `/sys/class/drm/${card}/device` : '';
            const vendor = card ? this._read(`${devicePath}/vendor`) : '';
            const device = card ? this._read(`${devicePath}/device`) : '';
            const model = this._read(`${devicePath}/product_name`) || (vendor && device ? `GPU ${vendor}:${device}` : `Graphics device ${index + 1}`);
            const usageText = card ? this._read(`${devicePath}/gpu_busy_percent`) : '';
            const usage = usageText === '' ? null : Number(usageText);
            const intelUsage = card && usage === null ? this._intelGpuUsage(card) : null;
            gpu.push({ name: `GPU ${index + 1}`, vendor, model,
                usage: Number.isFinite(usage) ? usage : intelUsage });
        }
        const drives = enabled.has('ssd') ? this._drives() : [];
        const ethernet = enabled.has('ethernet') ? this._network() : [];
        this._data = {
            cpu: cpuEnabled && this._options.cpuOverall ? cpu : null,
            cores: cpuEnabled && this._options.cpuLogical ? cores : [],
            gpu,
            memory: enabled.has('ram') && totalMemory ? Math.round(usedMemory * 100 / totalMemory) : null,
            cpuName: this._cpuName,
            usedMemory: Math.round(usedMemory / 1024), totalMemory: Math.round(totalMemory / 1024),
            drives,
            ethernet,
            options: this._options,
        };
        try { this._onUpdate(this._data); } catch (error) {
            Diagnostics.error('Could not update the system monitor panel', error);
        }
        this._pollNvidia();
    }
}

var SystemMonitorServiceClass = SystemMonitorService;

var SystemMonitorPanel = GObject.registerClass(class SystemMonitorPanel extends St.Widget {
    _init() {
        super._init({ layout_manager: new Clutter.BinLayout() });
        this._destroyed = false;
        this._data = {};
        this._gpuRows = new Map();
        this._driveRows = new Map();
        this._content = new St.BoxLayout({ vertical: true, x_expand: true, style_class: 'notchmon-system-monitor-content' });
        this.add_child(this._content);
        this._tiles = new St.BoxLayout({ vertical: true, x_expand: true, style_class: 'notchmon-monitor-tiles' });
        this._tileScroll = new St.ScrollView({
            x_expand: true,
            y_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            style_class: 'notchmon-monitor-scroll',
        });
        this._tileScroll.add_actor(this._tiles);
        this._content.add_child(this._tileScroll);
        this._tileRows = new Map();
    }

    // Build a compact graph tile and maintain histories for CPU and devices.
    _makeGraphRow(title) {
        const row = new St.BoxLayout({ vertical: true, x_expand: true, style_class: 'notchmon-monitor-row notchmon-monitor-tile' });
        const header = new St.BoxLayout({ vertical: false, x_expand: true });
        const label = new St.Label({ text: title, x_expand: true, style_class: 'notchmon-detail-title' });
        const value = new St.Label({ text: '—', style_class: 'notchmon-secondary-text' });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        header.add_child(label); header.add_child(value);
        const graph = new St.DrawingArea({ height: 40, x_expand: true });
        const history = [];
        const status = { highUsage: false };
        const series = new Map();
        graph.connect('repaint', area => {
            if (this._destroyed) return;
            const cr = area.get_context();
            try {
                const width = Math.max(1, area.width), height = Math.max(1, area.height);
                const top = 3, bottom = height - 3, chartHeight = bottom - top;
                cr.setLineWidth(1);
                cr.setSourceRGBA(1, 1, 1, 0.12);
                for (let i = 0; i <= 4; i++) {
                    const y = top + chartHeight * i / 4;
                    cr.moveTo(0, y); cr.lineTo(width, y);
                }
                for (let i = 0; i <= 4; i++) {
                    const x = width * i / 4;
                    cr.moveTo(x, top); cr.lineTo(x, bottom);
                }
                cr.stroke();
                const valid = history.map((point, index) => ({ point, index })).filter(item => item.point !== null);
                if (valid.length > 1) {
                    const first = valid[0].index, last = history.length - 1;
                    const coords = valid.map(({ point, index }) => [
                        width * (index - first) / Math.max(1, last - first),
                        bottom - chartHeight * Math.max(0, Math.min(100, point)) / 100,
                    ]);
                    cr.moveTo(coords[0][0], bottom);
                    cr.lineTo(coords[0][0], coords[0][1]);
                    for (let i = 1; i < coords.length; i++) cr.lineTo(coords[i][0], coords[i][1]);
                    cr.lineTo(coords[coords.length - 1][0], bottom);
                    cr.closePath();
                    if (status.highUsage)
                        cr.setSourceRGBA(1, 0.12, 0.12, 0.34);
                    else
                        cr.setSourceRGBA(1, 1, 1, 0.18);
                    cr.fillPreserve();
                    if (status.highUsage)
                        cr.setSourceRGBA(1, 0.2, 0.18, 0.98);
                    else
                        cr.setSourceRGBA(1, 1, 1, 0.96);
                    cr.setLineWidth(2);
                    cr.moveTo(coords[0][0], coords[0][1]);
                    for (let i = 1; i < coords.length; i++) cr.lineTo(coords[i][0], coords[i][1]);
                    cr.stroke();
                }
                for (const [coreName, points] of series) {
                    const coreValid = points.map((point, index) => ({ point, index })).filter(entry => entry.point !== null);
                    if (coreValid.length < 2) continue;
                    const coreIndex = Number(coreName.slice(5)) || 0;
                    const palette = [[0.25, 0.75, 1], [1, 0.55, 0.28], [0.55, 0.9, 0.45], [0.8, 0.55, 1]];
                    const color = palette[coreIndex % palette.length];
                    cr.setSourceRGBA(color[0], color[1], color[2], 0.85);
                    cr.setLineWidth(1);
                    coreValid.forEach(({ point, index }, i) => {
                        const x = width * index / Math.max(1, points.length - 1);
                        const y = bottom - chartHeight * Math.max(0, Math.min(100, point)) / 100;
                        if (i === 0) cr.moveTo(x, y); else cr.lineTo(x, y);
                    });
                    cr.stroke();
                }
            } finally {
                cr.$dispose();
            }
        });
        row.add_child(header); row.add_child(graph);
        return { row, label, value, graph, history, status, series };
    }

    _updateGraph(item, title, value, history, warnAtHighUsage = false) {
        item.label.text = title;
        const numericValue = Number(value);
        const highUsage = warnAtHighUsage && Number.isFinite(numericValue) && numericValue >= 90;
        item.status.highUsage = highUsage;
        item.value.text = value === null || value === undefined
            ? 'Usage unavailable'
            : `${highUsage ? '⚠️ ' : ''}${Math.round(numericValue || 0)}%`;
        item.value.set_style(highUsage ? 'color: #ff4d4f; font-weight: bold;' : '');
        history.push(value === null ? null : Math.max(0, Math.min(100, Number(value) || 0)));
        while (history.length > 60) history.shift();
        item.graph.queue_repaint();
    }

    // Arrange selected tiles and update graph points for enabled components.
    setData(data = {}) {
        if (this._destroyed) return;
        this._data = data;
        const desired = new Map();
        if (data.cpu !== null && data.cpu !== undefined) {
            desired.set('cpu-total', [data.cpuName || 'CPU total', data.cpu, '%']);
        } else if ((data.cores || []).length) {
            desired.set('cpu-total', ['Logical processors', null, '%']);
        }
        for (const item of data.gpu || [])
            desired.set(`gpu-${item.name}`, [`${item.name} · ${item.model || 'model unavailable'}`, item.usage, '%']);
        if (data.memory !== null && data.memory !== undefined) desired.set('ram', [`RAM ${data.usedMemory || 0}/${data.totalMemory || 0} MB`, data.memory, '%']);
        for (const drive of data.drives || []) desired.set(`ssd-${drive.name}`, [`SSD ${drive.name}`, drive.rate, ' MB/s']);
        for (const net of data.ethernet || []) desired.set(`net-${net.name}`, [`NET ${net.name}`, net.rate / 1024, ' KB/s']);
        const pinned = (data.options?.pinned || []).slice(0, 3);
        const family = key => key.startsWith('gpu-') ? 'gpu' : key.startsWith('ssd-') ? 'ssd' : key.startsWith('net-') ? 'ethernet' : key === 'cpu-total' ? 'cpu' : key;
        const pinnedTileKeys = [];
        for (const component of pinned) {
            const tile = [...desired.keys()].find(key => family(key) === component);
            if (tile) pinnedTileKeys.push(tile);
        }
        const ordered = [...desired].sort(([a], [b]) => {
            const aRank = pinnedTileKeys.indexOf(a), bRank = pinnedTileKeys.indexOf(b);
            return (aRank < 0 ? 3 : aRank) - (bRank < 0 ? 3 : bRank);
        });
        for (const [key, row] of this._tileRows) if (!desired.has(key)) { this._tiles.remove_child(row.row); row.row.destroy(); this._tileRows.delete(key); }
        for (const [key, [title, value, unit]] of ordered) {
            let row = this._tileRows.get(key);
            if (!row) { row = this._makeGraphRow(title); this._tileRows.set(key, row); }
            const existingChildren = this._tiles.get_children();
            if (existingChildren.indexOf(row.row) !== ordered.findIndex(entry => entry[0] === key)) {
                if (row.row.get_parent()) row.row.get_parent().remove_child(row.row);
                this._tiles.insert_child_at_index(row.row, ordered.findIndex(entry => entry[0] === key));
            }
            row.graph.height = data.options?.bigGraph && key === 'cpu-total' ? 120 : 40;
            if (unit === '%') {
                this._updateGraph(row, title, value, row.history, true);
                if (key === 'cpu-total' && (value === null || value === undefined))
                    row.value.text = `${(data.cores || []).length} processors`;
            } else {
                row.label.text = title;
                row.value.text = `${(Number(value) || 0).toFixed(1)}${unit}`;
            }
        }
        const cpuTile = this._tileRows.get('cpu-total');
        if (cpuTile) {
            const coreNames = new Set((data.cores || []).map(core => core.name));
            for (const name of cpuTile.series.keys()) if (!coreNames.has(name)) cpuTile.series.delete(name);
            for (const core of data.cores || []) {
                const history = cpuTile.series.get(core.name) || [];
                history.push(core.usage);
                while (history.length > 60) history.shift();
                cpuTile.series.set(core.name, history);
            }
            const coreSummary = (data.cores || []).map(core => `${core.name}: ${core.usage === null ? '—' : `${core.usage}%`}`).join(' · ');
            cpuTile.value.text = data.cpu !== null && data.cpu !== undefined
                ? `${Math.round(data.cpu)}% · ${data.cores.length} threads`
                : `${data.cores.length} processors`;
            cpuTile.graph.queue_repaint();
            if (!cpuTile.coreLegend) {
                cpuTile.coreLegend = new St.Label({ style_class: 'notchmon-secondary-text', x_expand: true });
                cpuTile.coreLegend.clutter_text.line_wrap = true;
                cpuTile.row.add_child(cpuTile.coreLegend);
            }
            cpuTile.coreLegend.text = coreSummary;
        }
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        super.destroy();
    }
});

var SystemMonitorPanelClass = SystemMonitorPanel;
