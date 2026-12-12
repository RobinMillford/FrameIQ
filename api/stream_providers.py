"""
Stream provider registry — builds embed URLs for multiple streaming sources.

Providers are ordered by preference; the first entry is the default source.
All providers are keyed by TMDb IDs.
"""
import os
import threading
import time

# ── Provider definitions ─────────────────────────────────────────────────────
# Each provider declares:
#   label    — human-readable name shown in the source switcher
#   base     — embed host (also used for postMessage origin allowlisting)
#   movie    — URL template for movies ({base} and {tmdb_id})
#   tv       — URL template for TV ({base}, {tmdb_id}, {season}, {episode})
#   quality  — display badge shown in server selector tooltip/pill
#   notes    — concise capability hint

RIVESTREAM = 'https://www.rivestream.app'

PROVIDERS = {
    'rive': {
        'label': 'Server 1 · Rive',
        'base': RIVESTREAM,
        'movie': '{base}/embed?type=movie&id={tmdb_id}',
        'tv': '{base}/embed?type=tv&id={tmdb_id}&season={season}&episode={episode}',
        # undocumented; harmless if ignored
        'resume_param': 't',
        'quality': 'HD / 4K',
        'notes': 'Multi-server & CC subtitles',
    },
    'vidking': {
        'label': 'Server 2 · VidKing',
        'base': 'https://www.vidking.net',
        'movie': '{base}/embed/movie/{tmdb_id}',
        'tv': '{base}/embed/tv/{tmdb_id}/{season}/{episode}',
        'resume_param': 't',  # documented convention
        'quality': 'HD / 1080p',
        'notes': 'Supports timestamp resume',
    },
    'vidy': {
        'label': 'Server 3 · Vidy',
        # apex 301-redirects to www — point straight at the final host
        'base': 'https://www.vidy.st',
        'movie': '{base}/movie/{tmdb_id}',
        'tv': '{base}/tv/{tmdb_id}/{season}/{episode}',
        'resume_param': 'progress',  # documented: start at N seconds
        'quality': 'HD',
        'notes': 'Supports progress resume',
    },
    'oneembed': {
        'label': 'Server 4 · 1Embed',
        'base': 'https://1embed.cc',
        'movie': '{base}/embed/movie/{tmdb_id}',
        'tv': '{base}/embed/tv/{tmdb_id}/{season}/{episode}',
        # no documented resume param
        'quality': 'HD',
        'notes': 'Backup mirror',
    },
}

DEFAULT_PROVIDER = os.getenv('STREAM_PROVIDER', 'rive')

# Origins trusted for player postMessage progress events
ALLOWED_ORIGINS = sorted({p['base'] for p in PROVIDERS.values()})


def build_embed_url(provider_key, media_type, tmdb_id,
                    season=None, episode=None, resume_time=0):
    """Build an embed URL for the given provider and media.

    Returns None if the provider is unknown or required params are missing.
    """
    provider = PROVIDERS.get(provider_key)
    if not provider:
        return None

    if media_type == 'tv':
        if season is None or episode is None:
            return None
        url = provider['tv'].format(
            base=provider['base'], tmdb_id=int(tmdb_id),
            season=int(season), episode=int(episode),
        )
    else:
        url = provider['movie'].format(
            base=provider['base'], tmdb_id=int(tmdb_id),
        )

    if resume_time > 0:
        param = provider.get('resume_param', 't')
        separator = '&' if '?' in url else '?'
        url += f'{separator}{param}={int(resume_time)}'
    return url


# ── Bounded server-report tracker (24h rolling window, zero DB migration) ───
_REPORT_TTL_SECONDS = 24 * 60 * 60
_REPORT_MAX_KEYS = 2000
_server_reports = {}  # (media_type, int(tmdb_id), provider_key) -> [timestamps]
_reports_lock = threading.Lock()


def _prune_reports(now):
    cutoff = now - _REPORT_TTL_SECONDS
    stale = []
    for k, stamps in _server_reports.items():
        kept = [ts for ts in stamps if ts >= cutoff]
        if kept:
            _server_reports[k] = kept
        else:
            stale.append(k)
    for k in stale:
        del _server_reports[k]
    if len(_server_reports) > _REPORT_MAX_KEYS:
        oldest = sorted(_server_reports.items(), key=lambda kv: kv[1][-1])
        for k, _ in oldest[:len(_server_reports) - _REPORT_MAX_KEYS]:
            del _server_reports[k]


def report_server_issue(provider_key, media_type, tmdb_id):
    """Record a broken-server report and return the active 24h report count."""
    if provider_key not in PROVIDERS:
        return None
    mtype = 'tv' if media_type in ('tv', 'anime') else 'movie'
    key = (mtype, int(tmdb_id), provider_key)
    now = time.time()
    with _reports_lock:
        _prune_reports(now)
        stamps = _server_reports.setdefault(key, [])
        stamps.append(now)
        return len(stamps)


def get_server_report_counts(media_type, tmdb_id):
    """Return {provider_key: count} of 24h issue reports for a title."""
    mtype = 'tv' if media_type in ('tv', 'anime') else 'movie'
    tid = int(tmdb_id)
    now = time.time()
    with _reports_lock:
        _prune_reports(now)
        return {
            k: len(_server_reports.get((mtype, tid, k), ()))
            for k in PROVIDERS
        }


def get_sources(media_type, tmdb_id, season=None, episode=None, resume_time=0):
    """Return the full ordered source list with pre-built URLs.

    The default provider comes first; every other provider follows in
    registry order so templates can render a fallback switcher directly.
    """
    default_key = (
        DEFAULT_PROVIDER if DEFAULT_PROVIDER in PROVIDERS else next(iter(PROVIDERS))
    )
    ordered_keys = [default_key] + [k for k in PROVIDERS if k != default_key]
    report_counts = get_server_report_counts(media_type, tmdb_id)

    sources = []
    for key in ordered_keys:
        p = PROVIDERS[key]
        sources.append({
            'key': key,
            'label': p['label'],
            'quality': p.get('quality', 'HD'),
            'notes': p.get('notes', ''),
            'resume_param': p.get('resume_param', 't'),
            'reports': report_counts.get(key, 0),
            'url': build_embed_url(
                key, media_type, tmdb_id, season, episode, resume_time
            ),
        })
    return [s for s in sources if s['url']]
