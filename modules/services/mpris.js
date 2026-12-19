imports.gi.versions.Soup = '3.0';

// MPRIS, Soup, and byte helpers used for player control and LRCLIB lyrics.
const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;
const Soup = imports.gi.Soup;
const ByteArray = imports.byteArray;
const MprisController = imports.ui.gestures.mprisController.MprisController;
const Diagnostics = {
    log: message => global.log(`[NotchMon] ${message}`),
    error: (message, error) => global.logError(`[NotchMon] ${message}${error ? `: ${error.stack || error.message || error}` : ''}`),
};

const PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const MAX_LYRICS_CACHE_SIZE = 50;

// Normalize player metadata before it reaches the UI.
function readTrackMetadata(metadata) {
    const artists = metadata['xesam:artist'] || [];
    const rawDuration = Number(metadata['mpris:length'] || 0);
    const duration = rawDuration > 0 ? rawDuration / 1000000 : 0;
    const rawArtUrl = metadata['mpris:artUrl'] || metadata['xesam:artUrl'] ||
        metadata['xesam:albumArtUrl'] || metadata['mpris:albumArtUrl'] || '';
    const artUrl = typeof rawArtUrl === 'string'
        ? rawArtUrl
        : rawArtUrl && typeof rawArtUrl.get_uri === 'function'
            ? rawArtUrl.get_uri()
            : rawArtUrl && typeof rawArtUrl.get_path === 'function'
                ? rawArtUrl.get_path()
                : '';
    return {
        title: String(metadata['xesam:title'] || 'Nothing playing'),
        artist: Array.isArray(artists) ? artists.join(', ') : String(artists || ''),
        album: String(metadata['xesam:album'] || ''),
        duration: Number.isFinite(duration) ? duration : 0,
        trackId: String(metadata['mpris:trackid'] || ''),
        artUrl: String(artUrl || ''),
        embeddedLyrics: String(metadata['xesam:asText'] || metadata['mpris:lyrics'] || ''),
    };
}

class MprisService {
    constructor(onUpdate) {
        this._onUpdate = onUpdate || (() => {});
        this._controller = null;
        this._soupSession = null;
        this._lyricsCancellable = null;
        this._player = null;
        this._playerPropSignal = 0;
        this._playerSeekedSignal = 0;
        this._watchedPlayer = null;
        this._trackId = '';
        this._currentTitle = '';
        this._currentArtist = '';
        this._currentAlbum = '';
        this._currentArtUrl = '';
        this._currentLyricsKey = '';
        this._currentPlainLyrics = '';
        this._currentSyncedLyrics = [];
        this._lyricsCache = new Map();
        this._requestedLyrics = new Set();
        this._latestPayload = null;
        this._metadataPending = false;
        this._metadataDirty = true;
        this._metadataGeneration = 0;
        this._metadataRequestToken = 0;
        this._positionPending = false;
        this._positionRequestToken = 0;
        this._statusPending = false;
        this._statusRequestToken = 0;
        this._canSeekPending = false;
        this._canSeekRequestToken = 0;
        this._timeouts = new Set();
        this._isPlaying = false;
        this._canSeek = false;
        this._position = 0;
        this._seekInFlight = false;
        this._duration = 0;
        this._destroyed = false;
        this._lastPayload = '';
        this._timer = 0;

        try {
            this._controller = new MprisController();
            this._soupSession = new Soup.Session();
            this._soupSession.timeout = 10;
            // Poll playback position once per second so the media progress bar
            // stays in step with the player between property-change signals.
            this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 1, () => {
                if (this._destroyed) {
                    this._timer = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._refresh();
                if (this._destroyed) {
                    this._timer = 0;
                    return GLib.SOURCE_REMOVE;
                }
                return GLib.SOURCE_CONTINUE;
            });
            this._refresh();
        } catch (error) {
            this.destroy();
            throw error;
        }
    }

    // Player selection, control actions, signal cleanup, and status polling.
    control(action, value) {
        const player = this._player;
        if (!player || !player.player_control) return;
        try {
            if (action === 'play-pause') {
                player.player_control.PlayPauseRemote(() => this._refresh());
            } else if (action === 'next') {
                player.next_track();
                this._addTimeout(250, () => {
                    this._refresh();
                    return GLib.SOURCE_REMOVE;
                });
            } else if (action === 'previous') {
                player.previous_track();
                this._addTimeout(250, () => {
                    this._refresh();
                    return GLib.SOURCE_REMOVE;
                });
            } else if (action === 'seek' && player.prop_handler && this._duration > 0) {
                const target = Math.max(0, Math.min(this._duration, Number(value) * this._duration));
                const previous = this._position;
                this._seekInFlight = true;
                this._position = target;
                this._publish({ position: target });
                if (this._trackId) {
                    player.player_control.SetPositionRemote(this._trackId, Math.round(target * 1000000));
                } else {
                    player.player_control.SeekRemote(Math.round((target - previous) * 1000000));
                }
                this._addTimeout(1500, () => {
                    this._seekInFlight = false;
                    return GLib.SOURCE_REMOVE;
                });
            }
        } catch (e) {
            global.logError(`NotchMon media command failed: ${e.message}`);
        }
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        this._metadataRequestToken++;
        this._positionRequestToken++;
        this._statusRequestToken++;
        this._canSeekRequestToken++;
        if (this._timer) {
            try { GLib.source_remove(this._timer); } catch (error) {
                global.logError(`NotchMon could not stop MPRIS polling: ${error.message}`);
            }
            this._timer = 0;
        }
        for (const sourceId of this._timeouts) {
            try { GLib.source_remove(sourceId); } catch (e) { /* Already removed. */ }
        }
        this._timeouts.clear();
        if (this._lyricsCancellable) {
            try { this._lyricsCancellable.cancel(); } catch (error) {
                global.logError(`NotchMon could not cancel lyrics loading: ${error.message}`);
            }
            this._lyricsCancellable = null;
        }
        this._detachPlayerSignals();
        if (this._soupSession) {
            try { this._soupSession.abort(); } catch (error) {
                global.logError(`NotchMon could not stop the lyrics session: ${error.message}`);
            }
            this._soupSession = null;
        }
        if (this._controller) {
            try { this._controller.shutdown(); } catch (error) {
                global.logError(`NotchMon could not stop the MPRIS controller: ${error.message}`);
            }
            this._controller = null;
        }
        this._player = null;
        this._latestPayload = null;
        this._currentSyncedLyrics = [];
        this._lyricsCache.clear();
        this._requestedLyrics.clear();
        this._onUpdate = () => {};
    }

    // Player signal and polling lifecycle
    _addTimeout(milliseconds, callback) {
        if (this._destroyed) return 0;
        const sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, milliseconds, () => {
            this._timeouts.delete(sourceId);
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            try { return callback(); } catch (error) {
                Diagnostics.error('Media timeout callback failed', error);
                return GLib.SOURCE_REMOVE;
            }
        });
        this._timeouts.add(sourceId);
        return sourceId;
    }

    _attachPlayerSignals(player) {
        if (this._watchedPlayer === player) return;
        this._detachPlayerSignals();
        this._watchedPlayer = player;
        if (!player) return;

        if (player.prop_handler) {
            try {
                this._playerPropSignal = player.prop_handler.connectSignal('PropertiesChanged', (proxy, sender, [iface]) => {
                    if (iface === PLAYER_IFACE && !this._destroyed) {
                        this._metadataDirty = true;
                        this._metadataGeneration++;
                        this._refresh();
                    }
                });
            } catch (e) {
                this._playerPropSignal = 0;
            }
        }
        if (player.player_control) {
            try {
                this._playerSeekedSignal = player.player_control.connectSignal('Seeked', (proxy, sender, [positionUs]) => {
                    if (this._destroyed || this._player !== player) return;
                    this._seekInFlight = false;
                    const sec = Number(positionUs) / 1000000;
                    if (Number.isFinite(sec) && sec >= 0) {
                        this._position = sec;
                        this._publish({ position: sec });
                    } else Diagnostics.error(`Ignoring invalid Seeked position: ${positionUs}`);
                });
            } catch (e) {
                this._playerSeekedSignal = 0;
            }
        }
    }

    _detachPlayerSignals() {
        if (this._watchedPlayer) {
            if (this._playerPropSignal && this._watchedPlayer.prop_handler) {
                try { this._watchedPlayer.prop_handler.disconnectSignal(this._playerPropSignal); } catch (e) { /* Player gone. */ }
            }
            if (this._playerSeekedSignal && this._watchedPlayer.player_control) {
                try { this._watchedPlayer.player_control.disconnectSignal(this._playerSeekedSignal); } catch (e) { /* Player gone. */ }
            }
        }
        this._playerPropSignal = 0;
        this._playerSeekedSignal = 0;
        this._watchedPlayer = null;
    }

    _refresh() {
        if (this._destroyed || !this._controller) return;
        try {
            this._refreshPlayerState();
        } catch (error) {
            Diagnostics.error('Media player refresh failed', error);
        }
    }

    _refreshPlayerState() {
        if (this._destroyed || !this._controller) return;
        if (this._seekInFlight) return;
        const player = this._controller.get_player();
        if (!player || !player.prop_handler) {
            this._detachPlayerSignals();
            this._player = null;
            this._trackId = '';
            this._position = 0;
            this._duration = 0;
            this._isPlaying = false;
            this._canSeek = false;
            this._currentTitle = '';
            this._currentArtist = '';
            this._currentAlbum = '';
            this._currentArtUrl = '';
            this._currentPlainLyrics = '';
            this._currentSyncedLyrics = [];
            this._currentLyricsKey = '';
            this._metadataDirty = true;
            this._publish({
                available: false,
                title: 'Nothing playing',
                artist: '',
                album: '',
                artUrl: '',
                lyrics: '',
                lyricLine: '',
                hasSyncedLyrics: false,
                playing: false,
                position: 0,
                duration: 0,
                canSeek: false,
                canControl: false,
                canPlay: false,
                canPause: false,
                canGoNext: false,
                canGoPrevious: false,
            });
            return;
        }

        if (this._player !== player) {
            this._player = player;
            this._metadataRequestToken++;
            this._metadataPending = false;
            this._metadataDirty = true;
            this._metadataGeneration++;
            this._positionPending = false;
            this._positionRequestToken++;
            this._statusPending = false;
            this._statusRequestToken++;
            this._canSeekPending = false;
            this._canSeekRequestToken++;
            this._attachPlayerSignals(player);
        }

        this._refreshPlaybackStatus(player);
        this._refreshCanSeek(player);
        this._refreshPosition(player);

        if (this._metadataPending || !this._metadataDirty) return;
        const metadataGeneration = this._metadataGeneration;
        const requestToken = ++this._metadataRequestToken;
        this._metadataPending = true;
        try {
            player.prop_handler.GetRemote(PLAYER_IFACE, 'Metadata', (result, error) => {
                if (requestToken === this._metadataRequestToken) this._metadataPending = false;
                if (this._destroyed || this._player !== player || requestToken !== this._metadataRequestToken || error) return;
                this._metadataDirty = metadataGeneration !== this._metadataGeneration;
                const metadata = unpack(result && result.length ? result[0] : {}) || {};
                const track = readTrackMetadata(metadata);
                const { title, artist, album, duration, trackId, artUrl } = track;

                const nextLyricsKey = this._lyricsKey(title, artist, album, duration);
                if (nextLyricsKey !== this._currentLyricsKey) {
                    this._positionRequestToken++;
                    this._positionPending = false;
                    this._position = 0;
                    Diagnostics.log(`Media track changed: ${title} — ${artist || 'Unknown artist'}.`);
                }
                this._trackId = trackId;
                this._duration = track.duration;
                this._currentTitle = title;
                this._currentArtist = artist;
                this._currentAlbum = album;
                this._currentArtUrl = artUrl;
                this._currentLyricsKey = nextLyricsKey;

                const rawEmbedded = track.embeddedLyrics;
                const cached = this._lyricsCache.get(nextLyricsKey);
                if (rawEmbedded) {
                    const parsed = parseLyricsPayload(rawEmbedded, '');
                    this._currentSyncedLyrics = parsed.synced;
                    this._currentPlainLyrics = parsed.plain;
                } else if (cached) {
                    this._currentSyncedLyrics = cached.synced;
                    this._currentPlainLyrics = cached.plain;
                } else {
                    this._currentSyncedLyrics = [];
                    this._currentPlainLyrics = '';
                }

                this._publish({
                    available: Boolean(metadata['xesam:title']),
                    title,
                    artist,
                    album,
                    artUrl,
                    playing: this._isPlaying,
                    position: this._position || 0,
                    duration: this._duration,
                    canSeek: Boolean(this._canSeek && player.can_control && this._duration > 0),
                    canControl: Boolean(player.can_control),
                    canPlay: Boolean(player.can_play),
                    canPause: Boolean(player.can_pause),
                    canGoNext: Boolean(player.can_go_next),
                    canGoPrevious: Boolean(player.can_go_previous),
                });

                if (!this._currentSyncedLyrics.length && !this._currentPlainLyrics) {
                    this._requestLyrics(title, artist, album, duration, player);
                }
            });
        } catch (e) {
            this._metadataPending = false;
        }
    }

    _refreshPosition(player) {
        if (this._positionPending) return;
        const requestToken = ++this._positionRequestToken;
        const requestTrackId = this._currentLyricsKey;
        this._positionPending = true;
        try {
            player.prop_handler.GetRemote(PLAYER_IFACE, 'Position', (result, error) => {
                if (requestToken === this._positionRequestToken) this._positionPending = false;
                if (this._destroyed || this._player !== player || requestToken !== this._positionRequestToken ||
                    requestTrackId !== this._currentLyricsKey || error || !result) return;
                const posSec = Number(unpack(result[0])) / 1000000;
                if (!Number.isFinite(posSec) || posSec < 0) {
                    Diagnostics.error(`Ignoring invalid playback position: ${posSec}`);
                    return;
                }
                this._position = posSec;
                if (!this._latestPayload || !this._latestPayload.available) return;
                this._publish({
                    position: this._position,
                    playing: this._isPlaying,
                    canSeek: Boolean(this._canSeek && player.can_control && this._duration > 0),
                });
            });
        } catch (e) {
            if (requestToken === this._positionRequestToken) this._positionPending = false;
            Diagnostics.error('Playback position request failed', e);
        }
    }

    _refreshPlaybackStatus(player) {
        if (this._statusPending) return;
        const requestToken = ++this._statusRequestToken;
        this._statusPending = true;
        try {
            player.prop_handler.GetRemote(PLAYER_IFACE, 'PlaybackStatus', (result, error) => {
                if (requestToken === this._statusRequestToken) this._statusPending = false;
                if (this._destroyed || this._player !== player || requestToken !== this._statusRequestToken || error || !result) return;
                this._isPlaying = unpack(result[0]) === 'Playing';
                if (this._latestPayload && this._latestPayload.available) {
                    this._publish({ playing: this._isPlaying });
                }
            });
        } catch (e) {
            if (requestToken === this._statusRequestToken) this._statusPending = false;
        }
    }

    _refreshCanSeek(player) {
        if (this._canSeekPending) return;
        const requestToken = ++this._canSeekRequestToken;
        this._canSeekPending = true;
        try {
            player.prop_handler.GetRemote(PLAYER_IFACE, 'CanSeek', (result, error) => {
                if (requestToken === this._canSeekRequestToken) this._canSeekPending = false;
                if (this._destroyed || this._player !== player || requestToken !== this._canSeekRequestToken) return;
                this._canSeek = !error && Boolean(result && unpack(result[0]));
            });
        } catch (e) {
            if (requestToken === this._canSeekRequestToken) this._canSeekPending = false;
        }
    }

    _publish(payload) {
        if (!payload || this._destroyed) return;
        this._latestPayload = { ...(this._latestPayload || {}), ...payload };
        if (payload.duration !== undefined) {
            this._duration = Number(payload.duration) || 0;
        }
        if (payload.position !== undefined) {
            this._position = Math.max(0, Number(payload.position) || 0);
        }

        const activeLyric = getActiveLyric(
            this._currentSyncedLyrics,
            this._position,
            this._currentPlainLyrics
        );
        const enrichedPayload = {
            ...this._latestPayload,
            artUrl: this._currentArtUrl,
            lyrics: this._currentPlainLyrics,
            lyricLine: activeLyric.line,
            nextLyricLine: activeLyric.nextLine,
            hasSyncedLyrics: this._currentSyncedLyrics.length > 0,
            position: this._position,
            duration: this._duration,
        };
        const encoded = JSON.stringify(enrichedPayload);
        if (encoded === this._lastPayload) return;
        this._lastPayload = encoded;
        try { this._onUpdate(enrichedPayload); } catch (error) {
            Diagnostics.error('Media UI update failed', error);
        }
    }

    // Lyrics cache keys, LRCLIB requests, and LRC parsing helpers.
    _lyricsKey(title, artist, album, duration) {
        return [title, artist, album, Math.round(duration || 0)].join('\u0000');
    }

    _requestLyrics(title, artist, album, duration, player) {
        const key = this._lyricsKey(title, artist, album, duration);
        if (!title || title === 'Nothing playing' || !artist || this._requestedLyrics.has(key) || !this._soupSession) return;
        this._requestedLyrics.add(key);
        if (this._requestedLyrics.size > MAX_LYRICS_CACHE_SIZE)
            this._requestedLyrics.delete(this._requestedLyrics.values().next().value);

        if (this._lyricsCancellable) this._lyricsCancellable.cancel();
        this._lyricsCancellable = new Gio.Cancellable();
        const cancellable = this._lyricsCancellable;

        const query = [
            `track_name=${encodeURIComponent(title)}`,
            `artist_name=${encodeURIComponent(artist)}`,
        ];
        if (album) query.push(`album_name=${encodeURIComponent(album)}`);
        if (duration > 0 && duration <= 3600) query.push(`duration=${Math.round(duration)}`);

        const message = Soup.Message.new('GET', `https://lrclib.net/api/get?${query.join('&')}`);
        if (!message) return;
        message.get_request_headers().append('User-Agent', 'NotchMon/0.5.0');

        this._soupSession.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable, (session, result) => {
            let parsed = { synced: [], plain: '' };
            try {
                const bytes = session.send_and_read_finish(result);
                if (message.get_status() === Soup.Status.OK && bytes && bytes.get_size() <= 1024 * 1024) {
                    const record = JSON.parse(ByteArray.toString(bytes.get_data()));
                    parsed = parseLyricsPayload(record.syncedLyrics || '', record.plainLyrics || '');
                }
            } catch (error) {
                if (!cancellable.is_cancelled())
                    Diagnostics.error(`Lyrics synchronization request failed for ${title}`, error);
            }

            if (this._destroyed) return;
            this._lyricsCache.set(key, parsed);
            if (this._lyricsCache.size > MAX_LYRICS_CACHE_SIZE)
                this._lyricsCache.delete(this._lyricsCache.keys().next().value);
            if (this._player !== player || this._currentLyricsKey !== key) return;
            if (!parsed.synced.length && !parsed.plain) return;
            this._currentSyncedLyrics = parsed.synced;
            this._currentPlainLyrics = parsed.plain;
            this._lastPayload = '';
            this._publish(this._latestPayload || {});
        });
    }
}

function parseLyricsPayload(syncedRaw, plainRaw) {
    const synced = parseSyncedLyrics(syncedRaw);
    const plain = normalizeLyrics(plainRaw || syncedRaw || '');
    return { synced, plain };
}

function parseSyncedLyrics(lrcText) {
    const lines = [];
    const text = String(lrcText || '');
    if (!text) return lines;

    const timestampRe = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
    for (const rawLine of text.split(/\r?\n/)) {
        const timestamps = [];
        let match;
        timestampRe.lastIndex = 0;
        while ((match = timestampRe.exec(rawLine)) !== null) {
            const minutes = Number(match[1]);
            const seconds = Number(match[2]);
            const fractionRaw = match[3] || '0';
            const fraction = Number(fractionRaw) / Math.pow(10, fractionRaw.length);
            const total = minutes * 60 + seconds + fraction;
            if (Number.isFinite(total)) timestamps.push(total);
        }
        if (!timestamps.length) continue;
        const cleanText = rawLine.replace(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g, '').trim();
        for (const time of timestamps) {
            lines.push({ time, text: cleanText || '♪' });
        }
    }
    lines.sort((a, b) => a.time - b.time);
    return lines;
}

function getActiveLyric(syncedLines, position, plainLyrics) {
    if (Array.isArray(syncedLines) && syncedLines.length > 0) {
        const pos = Math.max(0, Number(position) || 0) + 0.25;
        let low = 0;
        let high = syncedLines.length;
        while (low < high) {
            const middle = Math.floor((low + high) / 2);
            if (syncedLines[middle].time <= pos)
                low = middle + 1;
            else
                high = middle;
        }
        const idx = low - 1;
        if (idx < 0) {
            return { line: syncedLines[0].text, nextLine: syncedLines[1] ? syncedLines[1].text : '' };
        }
        return {
            line: syncedLines[idx].text,
            nextLine: syncedLines[idx + 1] ? syncedLines[idx + 1].text : '',
        };
    }
    return { line: plainLyrics || '', nextLine: '' };
}

function unpack(value) {
    if (value && typeof value.deep_unpack === 'function') return unpack(value.deep_unpack());
    if (value && typeof value.unpack === 'function') return unpack(value.unpack());
    if (Array.isArray(value)) return value.map(unpack);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unpack(item)]));
    }
    return value;
}

function normalizeLyrics(value) {
    return String(value || '')
        .replace(/\[\d{1,3}:\d{2}(?:[.:]\d+)?\]/g, '')
        .split(/\r?\n+/)
        .map(line => line.trim())
        .filter(Boolean)
        .join(' · ')
        .trim();
}

var MprisServiceClass = MprisService;
