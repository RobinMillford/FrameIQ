"""Tests for Step 2 watch-page streaming upgrades."""
import json
import subprocess

from api.stream_providers import ALLOWED_ORIGINS, get_sources


def _mock_movie(mid, **_kw):
    return {
        'id': mid,
        'title': 'Sample Movie',
        'poster_path': '/poster.jpg',
        'backdrop_path': '/backdrop.jpg',
        'overview': 'Overview',
        'release_date': '2025-01-01',
        'runtime': '120 min',
        'genres': ['Sci-Fi'],
        'vote_average': 8.1,
        'recommendations': [],
    }


def _mock_show(sid, **_kw):
    return {
        'id': sid,
        'name': 'Sample Show',
        'poster_path': '/poster.jpg',
        'backdrop_path': '/backdrop.jpg',
        'overview': 'Show overview',
        'status': 'Returning Series',
        'number_of_seasons': 2,
        'seasons': [
            {'season_number': 1, 'episode_count': 10},
            {'season_number': 2, 'episode_count': 8},
        ],
        'genres': ['Drama'],
        'vote_average': 8.5,
    }


class TestResumeAndControls:
    def test_get_sources_exposes_resume_param(self):
        sources = get_sources('movie', 603, resume_time=125)
        by_key = {s['key']: s for s in sources}
        assert by_key['rive']['resume_param'] == 't'
        assert by_key['vidy']['resume_param'] == 'progress'
        assert by_key['rive']['url'].endswith('&t=125')
        assert by_key['vidy']['url'].endswith('?progress=125')

    def test_watch_movie_renders_upgraded_controls_and_resume(self, client, monkeypatch):
        monkeypatch.setattr('api.tmdb_client.fetch_movie_details', _mock_movie)
        r = client.get('/watch/movie/603?t=240')
        assert r.status_code == 200
        html = r.get_data(as_text=True)
        for token in (
            'ad-shield-btn',
            'lights-btn',
            'resume-btn',
            'player-stall',
            'watch-player.js',
            'media-comments.js',
            'data-media-id="603"',
            'data-media-type="movie"',
            '&amp;t=240',
        ):
            assert token in html, f'missing {token!r} in watch_movie.html'
        for origin in ALLOWED_ORIGINS:
            assert origin in html

    def test_watch_movie_clamps_and_ignores_invalid_resume_query(self, client, monkeypatch):
        monkeypatch.setattr('api.tmdb_client.fetch_movie_details', _mock_movie)
        bad = client.get('/watch/movie/603?t=notanumber')
        assert bad.status_code == 200
        assert 't=notanumber' not in bad.get_data(as_text=True)

        huge = client.get('/watch/movie/603?resume=9999999')
        assert huge.status_code == 200
        assert 't=86400' in huge.get_data(as_text=True)

    def test_watch_tv_renders_binge_controls_and_comments(self, client, monkeypatch):
        monkeypatch.setattr('api.tmdb_client.fetch_tv_show_details', _mock_show)
        r = client.get('/watch/tv/1396/2/3?provider=vidy&t=95')
        assert r.status_code == 200
        html = r.get_data(as_text=True)
        for token in (
            'prev-ep-btn',
            'next-ep-btn',
            'autonext-btn',
            'next-ep-banner',
            'ad-shield-btn',
            'lights-btn',
            'resume-btn',
            'player-stall',
            'watch-player.js',
            'media-comments.js',
            'data-media-id="1396"',
            'data-media-type="tv"',
            'https://www.vidy.st/tv/1396/2/3?progress=95',
        ):
            assert token in html, f'missing {token!r} in watch_tv.html'


class TestWatchPlayerJsHelpers:
    def test_pure_helpers_in_node(self):
        script = r"""
        const fs = require('fs');
        const vm = require('vm');
        const code = fs.readFileSync('static/js/watch-player.js', 'utf8');
        const sandbox = {
            window: {},
            document: {
                addEventListener() {},
                querySelector() { return null; },
                querySelectorAll() { return []; },
                getElementById() { return null; },
                cookie: '',
                body: { classList: { contains() { return false; }, toggle() {}, remove() {} } },
            },
            navigator: {},
            localStorage: { getItem() { return null; }, setItem() {} },
            requestAnimationFrame(fn) { fn(); },
            URL,
        };
        sandbox.window = sandbox;
        sandbox.window.addEventListener = () => {};
        vm.runInNewContext(code, sandbox);
        const P = sandbox.FrameIQWatchPlayer;

        const out = {
            fmtShort: P.formatDuration(75),
            fmtLong: P.formatDuration(3665),
            urlRive: P.withResumeParam('https://www.rivestream.app/embed?type=movie&id=603', 't', 180),
            urlVidy: P.withResumeParam('https://www.vidy.st/tv/1/1/1', 'progress', 90),
            urlTooEarly: P.withResumeParam('https://www.vidy.st/tv/1/1/1', 'progress', 5),
            parsedNested: P.parsePlayerMessage(
                JSON.stringify({ event: 'PLAYER_EVENT', data: { event: 'timeupdate', currentTime: 420, duration: 500 } }),
                ['https://www.vidking.net']
            ),
            parsedEnded: P.parsePlayerMessage({ event: 'ended' }, ['https://www.rivestream.app']),
            parsedGarbage: P.parsePlayerMessage('not-json', []),
        };
        console.log(JSON.stringify(out));
        """
        proc = subprocess.run(
            ['node', '-e', script],
            capture_output=True, text=True, check=True,
        )
        res = json.loads(proc.stdout)
        assert res['fmtShort'] == '1:15'
        assert res['fmtLong'] == '1:01:05'
        assert res['urlRive'] == 'https://www.rivestream.app/embed?type=movie&id=603&t=180'
        assert res['urlVidy'] == 'https://www.vidy.st/tv/1/1/1?progress=90'
        assert res['urlTooEarly'] == 'https://www.vidy.st/tv/1/1/1'
        assert res['parsedNested']['currentTime'] == 420
        assert res['parsedNested']['duration'] == 500
        assert res['parsedEnded']['ended'] is True
        assert res['parsedGarbage'] is None
