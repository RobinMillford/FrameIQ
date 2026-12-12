/**
 * Shared watch-page player controller (movies + TV).
 *
 * Provides:
 *   - Multi-server switching with cross-server timestamp preservation
 *   - Load-stall timeout notice ("Try next server" / "Reload")
 *   - Ad Shield (opt-in iframe sandbox blocking popups & top redirects)
 *   - Theater mode (T/Esc) & Lights-Out focus dimmer (L)
 *   - Origin-allowlisted postMessage progress tracking -> localStorage resume
 *     + 85% auto-watched callback + TV near-end Next Episode trigger
 *   - Shared watchlist, share, CSRF, and toast helpers
 */
(function (global) {
    'use strict';

    const SANDBOX_FLAGS =
        'allow-scripts allow-same-origin allow-forms allow-presentation allow-encrypted-media';
    const SHIELD_STORAGE_KEY = 'fiq_ad_shield';
    const AUTONEXT_STORAGE_KEY = 'fiq_auto_next';
    const ANIME_AUDIO_STORAGE_KEY = 'fiq_anime_audio';
    const STALL_TIMEOUT_MS = 10000;
    const MIN_RESUME_SECONDS = 15;
    const AUTO_WATCH_RATIO = 0.85;

    function getCsrf() {
        const meta = document.querySelector('meta[name="csrf-token"]');
        if (meta && meta.content) return meta.content;
        const m = document.cookie.match(/csrf_token=([^;]+)/);
        return m ? m[1] : '';
    }

    function formatDuration(seconds) {
        const s = Math.max(0, Math.floor(Number(seconds) || 0));
        const hrs = Math.floor(s / 3600);
        const mins = Math.floor((s % 3600) / 60);
        const secs = s % 60;
        const pad = (n) => String(n).padStart(2, '0');
        return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
    }

    function withResumeParam(baseUrl, paramName, seconds) {
        const sec = Math.floor(Number(seconds) || 0);
        if (sec < MIN_RESUME_SECONDS || !baseUrl) return baseUrl;
        const key = encodeURIComponent(paramName || 't');
        try {
            const u = new URL(baseUrl);
            u.searchParams.set(key, String(sec));
            return u.toString();
        } catch {
            const sep = baseUrl.includes('?') ? '&' : '?';
            return `${baseUrl}${sep}${key}=${sec}`;
        }
    }

    function parsePlayerMessage(rawData, allowedOrigins) {
        let data = rawData;
        if (typeof data === 'string') {
            try {
                data = JSON.parse(data);
            } catch {
                return null;
            }
        }
        if (!data || typeof data !== 'object') return null;

        // Unwrap nested envelopes common across VidKing / Rive / Vidy embeds
        const payload = (data.data && typeof data.data === 'object') ? data.data : data;
        const eventName = String(
            data.event || data.type || payload.event || ''
        ).toLowerCase();

        const currentTime = Number(
            payload.currentTime ?? payload.time ?? payload.progress ??
            payload.watchedDuration ?? data.currentTime ?? data.progress
        );
        const duration = Number(
            payload.duration ?? payload.totalDuration ?? data.duration
        );

        const ended = eventName === 'ended' || eventName === 'complete' ||
            payload.ended === true;

        if (!Number.isFinite(currentTime) && !ended) return null;

        return {
            event: eventName,
            currentTime: Number.isFinite(currentTime) && currentTime >= 0 ? currentTime : 0,
            duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
            ended,
            allowedOrigins,
        };
    }

    function createController(opts) {
        const sources = Array.isArray(opts.sources) ? opts.sources : [];
        const allowedOrigins = new Set(Array.isArray(opts.allowedOrigins) ? opts.allowedOrigins : []);
        const frame = document.getElementById('player-frame');
        const skeleton = document.getElementById('player-skeleton');
        const stallEl = document.getElementById('player-stall');
        const shieldBtn = document.getElementById('ad-shield-btn');
        const lightsBtn = document.getElementById('lights-btn');
        const resumeBtn = document.getElementById('resume-btn');
        const resumeLabel = document.getElementById('resume-label');
        const reportBtn = document.getElementById('report-server-btn');
        const subsDrawer = document.getElementById('subtitles-drawer');
        const subsBtn = document.getElementById('subs-btn');
        const reportedKeys = new Set();

        const resumeKey = opts.mediaType === 'movie'
            ? `fiq_resume_movie_${opts.tmdbId}`
            : `fiq_resume_tv_${opts.tmdbId}_s${opts.season}e${opts.episode}`;

        let activeKey = opts.activeProvider || (sources[0] && sources[0].key) || '';
        let currentPos = Number(opts.initialResume || 0);
        let stallTimer = null;
        let idleTimer = null;
        let lastSavedAt = 0;
        let autoWatchedSent = false;
        let nearEndTriggered = false;
        let toastTimer = null;

        function showToast(msg) {
            const t = document.getElementById('toast');
            const m = document.getElementById('toast-msg');
            if (!t || !m) return;
            m.textContent = msg;
            t.classList.add('show');
            clearTimeout(toastTimer);
            toastTimer = setTimeout(() => t.classList.remove('show'), 3000);
        }

        function startStallTimer() {
            clearTimeout(stallTimer);
            if (stallEl) stallEl.classList.add('hidden');
            stallTimer = setTimeout(() => {
                if (skeleton && skeleton.style.display !== 'none' && stallEl) {
                    stallEl.classList.remove('hidden');
                }
            }, STALL_TIMEOUT_MS);
        }

        function setLoading(loading) {
            if (!skeleton) return;
            skeleton.style.display = loading ? 'flex' : 'none';
            if (loading) {
                startStallTimer();
            } else {
                clearTimeout(stallTimer);
                if (stallEl) stallEl.classList.add('hidden');
            }
        }

        function loadSavedPosition() {
            try {
                const raw = localStorage.getItem(resumeKey);
                if (!raw) return null;
                const parsed = JSON.parse(raw);
                if (!parsed || typeof parsed.currentTime !== 'number') return null;
                return parsed;
            } catch {
                return null;
            }
        }

        function savePosition(seconds, duration) {
            if (seconds < MIN_RESUME_SECONDS) return;
            const now = Date.now();
            if (now - lastSavedAt < 4000) return;
            lastSavedAt = now;
            try {
                localStorage.setItem(resumeKey, JSON.stringify({
                    currentTime: Math.floor(seconds),
                    duration: Math.floor(duration || 0),
                    updatedAt: now,
                }));
            } catch {
                // Storage quota or private-mode restriction
            }
        }

        function updateResumeButton(seconds) {
            if (!resumeBtn || !resumeLabel) return;
            if (seconds >= MIN_RESUME_SECONDS) {
                resumeLabel.textContent = `Resume ${formatDuration(seconds)}`;
                resumeBtn.classList.remove('hidden');
                resumeBtn.dataset.seconds = String(Math.floor(seconds));
            } else {
                resumeBtn.classList.add('hidden');
            }
        }

        function sourceForKey(key) {
            return sources.find((s) => s.key === key);
        }

        function switchSource(key, resumeAt) {
            const src = sourceForKey(key);
            if (!src || !frame) return;
            const targetSecs = typeof resumeAt === 'number' ? resumeAt : currentPos;
            const targetUrl = withResumeParam(src.url, src.resume_param, targetSecs);
            if (frame.src === targetUrl && resumeAt === undefined) return;

            activeKey = key;
            setLoading(true);
            frame.src = targetUrl;

            document.querySelectorAll('#source-switcher .src-btn, #theater-bar .src-btn')
                .forEach((b) => b.classList.toggle('active', b.dataset.key === key));
            if (reportBtn) {
                const alreadyReported = reportedKeys.has(key);
                reportBtn.disabled = alreadyReported;
                reportBtn.classList.toggle('opacity-50', alreadyReported);
            }
        }

        function reportCurrentServer() {
            const key = activeKey;
            if (!key || reportedKeys.has(key)) return;
            reportedKeys.add(key);
            if (reportBtn) {
                reportBtn.disabled = true;
                reportBtn.classList.add('opacity-50');
            }
            fetch('/api/watch/report-server', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRFToken': getCsrf(),
                },
                body: JSON.stringify({
                    provider: key,
                    media_type: opts.mediaType || 'movie',
                    tmdb_id: opts.tmdbId,
                }),
            })
            .then((r) => r.json())
            .then((res) => {
                const btn = document.querySelector(`#source-switcher .src-btn[data-key="${key}"]`);
                if (btn && !btn.querySelector('.srv-warn')) {
                    const warn = document.createElement('span');
                    warn.className = 'srv-warn ml-1 text-[10px] text-amber-300';
                    warn.title = `${res.reports || 1} issue report(s) in last 24h`;
                    warn.textContent = '⚠';
                    btn.appendChild(warn);
                }
                showToast('Server reported — switching to backup server');
                tryNextSource();
            })
            .catch(() => {
                showToast('Switching to backup server');
                tryNextSource();
            });
        }

        function toggleSubtitlesMenu(force) {
            if (!subsDrawer) return;
            const open = force === undefined ? subsDrawer.classList.contains('hidden') : Boolean(force);
            subsDrawer.classList.toggle('hidden', !open);
            if (subsBtn) {
                subsBtn.classList.toggle('active', open);
                subsBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
            }
        }

        function setAnimeAudio(mode) {
            const clean = mode === 'dub' ? 'dub' : 'sub';
            try { localStorage.setItem(ANIME_AUDIO_STORAGE_KEY, clean); } catch { /* ignore */ }
            document.querySelectorAll('[data-audio-mode]').forEach((el) => {
                const isSel = el.dataset.audioMode === clean;
                el.classList.toggle('active', isSel);
                el.setAttribute('aria-pressed', isSel ? 'true' : 'false');
            });
        }

        function tryNextSource() {
            if (sources.length < 2) {
                reloadCurrent();
                return;
            }
            const idx = sources.findIndex((s) => s.key === activeKey);
            const next = sources[(idx + 1) % sources.length];
            if (next) {
                switchSource(next.key);
                showToast(`Switched to ${next.label}`);
            }
        }

        function reloadCurrent() {
            const src = sourceForKey(activeKey);
            if (!src || !frame) return;
            setLoading(true);
            const base = withResumeParam(src.url, src.resume_param, currentPos);
            frame.src = 'about:blank';
            requestAnimationFrame(() => { frame.src = base; });
        }

        function applyShieldState(enabled, reload) {
            if (!frame) return;
            if (enabled) {
                frame.setAttribute('sandbox', SANDBOX_FLAGS);
            } else {
                frame.removeAttribute('sandbox');
            }
            if (shieldBtn) {
                shieldBtn.classList.toggle('active', enabled);
                shieldBtn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
                const lbl = shieldBtn.querySelector('.shield-state');
                if (lbl) lbl.textContent = enabled ? 'On' : 'Off';
            }
            try {
                localStorage.setItem(SHIELD_STORAGE_KEY, enabled ? '1' : '0');
            } catch { /* ignore */ }
            if (reload) reloadCurrent();
        }

        function toggleAdShield() {
            if (!frame) return;
            const next = !frame.hasAttribute('sandbox');
            applyShieldState(next, true);
            showToast(next
                ? 'Ad Shield ON — popups blocked (turn off if a server fails to play)'
                : 'Ad Shield OFF');
        }

        function toggleTheater(on) {
            const enable = on === undefined ? !document.body.classList.contains('theater') : on;
            document.body.classList.toggle('theater', enable);
            if (!enable) document.body.classList.remove('idle-cursor');
        }

        function toggleLights(on) {
            const enable = on === undefined ? !document.body.classList.contains('lights-off') : on;
            document.body.classList.toggle('lights-off', enable);
            if (lightsBtn) {
                lightsBtn.classList.toggle('active', enable);
                lightsBtn.setAttribute('aria-pressed', enable ? 'true' : 'false');
            }
        }

        function resumeSaved() {
            const secs = Number(resumeBtn?.dataset.seconds || currentPos || 0);
            if (secs < MIN_RESUME_SECONDS) return;
            currentPos = secs;
            switchSource(activeKey, secs);
            showToast(`Resuming at ${formatDuration(secs)}`);
        }

        function handleMessage(event) {
            if (!allowedOrigins.has(event.origin)) return;
            const parsed = parsePlayerMessage(event.data, allowedOrigins);
            if (!parsed) return;

            if (parsed.currentTime > 0) {
                currentPos = parsed.currentTime;
                savePosition(parsed.currentTime, parsed.duration);
                updateResumeButton(parsed.currentTime);
            }

            if (parsed.duration > 0) {
                const ratio = parsed.currentTime / parsed.duration;
                if (ratio >= AUTO_WATCH_RATIO && !autoWatchedSent && opts.isAuth &&
                        typeof opts.onAutoComplete === 'function') {
                    autoWatchedSent = true;
                    opts.onAutoComplete();
                }
                const remaining = parsed.duration - parsed.currentTime;
                if ((parsed.ended || (remaining >= 0 && remaining <= 25)) &&
                        !nearEndTriggered && typeof opts.onNearEnd === 'function') {
                    nearEndTriggered = true;
                    opts.onNearEnd(parsed.ended);
                }
            } else if (parsed.ended && !nearEndTriggered &&
                    typeof opts.onNearEnd === 'function') {
                nearEndTriggered = true;
                opts.onNearEnd(true);
            }
        }

        if (frame) {
            frame.addEventListener('load', () => setLoading(false));
            startStallTimer();
        }

        document.addEventListener('mousemove', () => {
            if (!document.body.classList.contains('theater')) return;
            document.body.classList.remove('idle-cursor');
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => document.body.classList.add('idle-cursor'), 2500);
        });

        document.addEventListener('keydown', (e) => {
            if (/input|textarea|select/i.test(e.target.tagName) || e.target.isContentEditable) return;
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            const lower = e.key.toLowerCase();
            if (e.key === 'Escape') {
                if (document.body.classList.contains('theater')) toggleTheater(false);
                if (document.body.classList.contains('lights-off')) toggleLights(false);
                return;
            }
            if (lower === 't') return toggleTheater();
            if (lower === 'l') return toggleLights();
            if (lower === 's') return toggleAdShield();
            if (lower === 'n' && typeof opts.onNextEpisode === 'function') return opts.onNextEpisode();
            if (lower === 'p' && typeof opts.onPrevEpisode === 'function') return opts.onPrevEpisode();
            const n = parseInt(e.key, 10);
            if (n >= 1 && n <= sources.length) switchSource(sources[n - 1].key);
        });

        global.addEventListener('message', handleMessage);

        // Restore Ad Shield preference without triggering an extra reload on boot
        try {
            if (localStorage.getItem(SHIELD_STORAGE_KEY) === '1') {
                applyShieldState(true, false);
            }
        } catch { /* ignore */ }

        // Surface Resume button if we have a saved position (from query or storage)
        const saved = loadSavedPosition();
        if (saved && saved.currentTime >= MIN_RESUME_SECONDS && currentPos < MIN_RESUME_SECONDS) {
            currentPos = saved.currentTime;
        }
        updateResumeButton(currentPos);

        // Restore Anime Sub/Dub preference if present on page
        try {
            const savedAudio = localStorage.getItem(ANIME_AUDIO_STORAGE_KEY);
            if (savedAudio === 'sub' || savedAudio === 'dub') {
                setAnimeAudio(savedAudio);
            }
        } catch { /* ignore */ }

        return {
            switchSource,
            tryNextSource,
            reloadCurrent,
            reportCurrentServer,
            toggleSubtitlesMenu,
            setAnimeAudio,
            toggleAdShield,
            toggleTheater,
            toggleLights,
            resumeSaved,
            showToast,
            getCsrf,
            isAutoNextEnabled() {
                try { return localStorage.getItem(AUTONEXT_STORAGE_KEY) !== '0'; } catch { return true; }
            },
            setAutoNextEnabled(enabled) {
                try { localStorage.setItem(AUTONEXT_STORAGE_KEY, enabled ? '1' : '0'); } catch { /* ignore */ }
            },
        };
    }

    function initWatchlistToggle(opts) {
        let inWatchlist = Boolean(opts.initialInWatchlist);
        const btn = document.getElementById('watchlist-btn');
        const icon = document.getElementById('watchlist-icon');
        const label = document.getElementById('watchlist-label');

        function render() {
            if (!btn) return;
            btn.className = 'flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all ' +
                (inWatchlist ? 'bg-green-600/90 hover:bg-green-500 text-white'
                             : 'bg-white/10 hover:bg-white/20 text-white');
            if (icon) icon.className = 'fas ' + (inWatchlist ? 'fa-check' : 'fa-plus');
            if (label) label.textContent = inWatchlist ? 'In Watchlist' : 'Watchlist';
        }

        function toggle() {
            const url = inWatchlist
                ? `/remove_from_watchlist/${opts.tmdbId}/${opts.mediaType}`
                : `/add_to_watchlist/${opts.tmdbId}/${opts.mediaType}`;
            fetch(url)
                .then((r) => { if (!r.ok) throw new Error(); })
                .then(() => {
                    inWatchlist = !inWatchlist;
                    render();
                    if (opts.showToast) opts.showToast(inWatchlist ? 'Added to watchlist' : 'Removed from watchlist');
                })
                .catch(() => { if (opts.showToast) opts.showToast('Could not update watchlist'); });
        }

        return { toggle, render };
    }

    function sharePage(title, showToast) {
        const url = global.location.href;
        if (navigator.share) {
            navigator.share({ title, url }).catch(() => {});
        } else if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(url)
                .then(() => { if (showToast) showToast('Link copied'); })
                .catch(() => { if (showToast) showToast('Could not copy link'); });
        }
    }

    global.FrameIQWatchPlayer = {
        createController,
        initWatchlistToggle,
        sharePage,
        getCsrf,
        formatDuration,
        withResumeParam,
        parsePlayerMessage,
    };
})(window);
