"""Shared helpers for the browser scenario tests.

Runs the site from a local static server and drives the installed Google Chrome
through Playwright with fake camera/microphone input (a generated WAV file).
"""
import contextlib
import math
import os
import random
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.request
import wave

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
SAMPLE_RATE = 48000
MEDIA_DIR = os.path.join(tempfile.gettempdir(), 'v2s_e2e_media')

# Before the switch the new recorder is app_next.html and the legacy one app.html;
# after it, the new recorder is app.html and the legacy one app_legacy.html.
NEXT_PAGE = 'app_next.html' if os.path.exists(os.path.join(REPO, 'app_next.html')) else 'app.html'


def next_url(base):
    """The recorder with its current ?v= (otherwise it reloads itself once to add it)."""
    import json
    with open(os.path.join(REPO, 'version.json'), encoding='utf-8') as handle:
        versions = json.load(handle)
    key = 'nextAppVersion' if NEXT_PAGE == 'app_next.html' else 'appVersion'
    return f"{base}/{NEXT_PAGE}?v={versions.get(key, versions.get('appVersion'))}"
LEGACY_PAGE = 'app_legacy.html' if os.path.exists(os.path.join(REPO, 'app_legacy.html')) else 'app.html'


def _write_wav(path, seconds, sample_fn):
    random.seed(0)
    with wave.open(path, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        frames = bytearray()
        for i in range(int(seconds * SAMPLE_RATE)):
            v = max(-1.0, min(1.0, sample_fn(i / SAMPLE_RATE)))
            frames += struct.pack('<h', int(v * 32767))
        w.writeframes(bytes(frames))


def _speech(t):
    """1.2 s of voiced, syllable-shaped sound then 0.8 s of near silence, repeating."""
    cyc = t % 2.0
    if cyc < 1.2:
        env = 0.5 * (1 - math.cos(2 * math.pi * (cyc / 0.3)))
        return 0.12 * env * (math.sin(2 * math.pi * 180 * t) + 0.5 * math.sin(2 * math.pi * 360 * t)) \
            + 0.01 * (random.random() - 0.5)
    return 0.002 * (random.random() - 0.5)


def _fan(t):
    """Steady broadband noise (a fan / air conditioner): loud enough to pass level checks, no speech."""
    return 0.035 * (random.random() - 0.5)


def _quiet(t):
    return 0.003 * (random.random() - 0.5)


def _loud(t):
    return 1.0 if math.sin(2 * math.pi * 220 * t) >= 0 else -1.0


def media_file(kind):
    """Path to a generated fake-microphone WAV: speech, fan, quiet or loud."""
    os.makedirs(MEDIA_DIR, exist_ok=True)
    path = os.path.join(MEDIA_DIR, f'{kind}.wav')
    if not os.path.exists(path):
        fn = {'speech': _speech, 'fan': _fan, 'quiet': _quiet, 'loud': _loud}[kind]
        _write_wav(path, 12, fn)
    return path


def _free_port():
    with contextlib.closing(socket.socket(socket.AF_INET, socket.SOCK_STREAM)) as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


@contextlib.contextmanager
def static_server():
    port = _free_port()
    # A larger connection queue than http.server's 5: a browser opens many connections at
    # once, and older Pythons reset the ones that do not fit.
    server = ('import functools, http.server as h\n'
              'class S(h.ThreadingHTTPServer):\n    request_queue_size = 256\n    daemon_threads = True\n'
              f'S(("127.0.0.1", {port}), functools.partial(h.SimpleHTTPRequestHandler, directory={str(REPO)!r})).serve_forever()\n')
    proc = subprocess.Popen(
        [sys.executable, '-c', server],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    base = f'http://127.0.0.1:{port}'
    try:
        for _ in range(50):
            try:
                urllib.request.urlopen(base + '/version.json', timeout=1)
                break
            except Exception:
                time.sleep(0.1)
        yield base
    finally:
        proc.terminate()
        proc.wait(timeout=5)


async def launch(playwright, audio='speech', viewport=None, init_scripts=(), authed=True,
                 has_touch=False, is_mobile=False, engine='chrome', media=None, fsa=False, real_history=False):
    """Returns (browser, context, page, errors).

    engine: 'chrome' (installed Google Chrome), 'webkit' (Safari's engine) or 'firefox'.
    media:  'fake'  - Chrome's fake camera + the generated WAV as microphone (Chrome only)
            'shim'  - synthetic camera and voice from shims.MEDIA_SHIM (any engine; the
                      sound can be switched during a test with window.__v2sAudio.set()).
            Default: 'fake' on Chrome, 'shim' elsewhere.
    fsa:    inject shims.FSA_SHIM (Chrome's File System Access rules on a private folder).
    real_history: serve the site's own participant history (newset/participant-history.json).
            Default: an empty history, so a scenario using a real ID (SEMG4, …) is not moved
            by the patients' real reading; a scenario's own page.route takes precedence.
    """
    from shims import FSA_SHIM, MEDIA_SHIM, MUTE_SHIM
    media = media or ('fake' if engine == 'chrome' else 'shim')
    if engine == 'chrome':
        args = ['--autoplay-policy=no-user-gesture-required', '--mute-audio']
        if media == 'fake':
            args += ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
                     '--use-file-for-fake-audio-capture=' + media_file(audio)]
        browser = await playwright.chromium.launch(channel='chrome', headless=True, args=args)
    elif engine == 'webkit':
        browser = await playwright.webkit.launch(headless=True)
    elif engine == 'firefox':
        browser = await playwright.firefox.launch(headless=True, firefox_user_prefs={
            'media.autoplay.default': 0, 'media.autoplay.blocking_policy': 0, 'media.volume_scale': '0.0'})
    else:
        raise ValueError(engine)
    options = dict(viewport=viewport or {'width': 1440, 'height': 900}, accept_downloads=True, has_touch=has_touch)
    if engine != 'firefox':
        options['is_mobile'] = is_mobile
    if engine == 'chrome' and media == 'fake':
        options['permissions'] = ['camera', 'microphone']
    context = await browser.new_context(**options)
    await context.add_init_script(MUTE_SHIM)
    if authed:
        await context.add_init_script("sessionStorage.setItem('v2s_auth_ok','1');")
    if media == 'shim':
        await context.add_init_script(f"sessionStorage.setItem('__audio_kind', {audio!r});")
        await context.add_init_script(MEDIA_SHIM)
    if fsa:
        await context.add_init_script(FSA_SHIM)
    for script in init_scripts:
        await context.add_init_script(script)
    if not real_history:
        async def empty_history(route):
            await route.fulfill(status=200, content_type='application/json', body='{"updated": "test", "participants": {}}')
        await context.route('**/newset/participant-history.json*', empty_history)
    # Closing several Chromes at once can hang (Chrome 155): close the context first, and
    # never wait more than 15 s for the browser itself.
    import asyncio
    close_browser = browser.close

    async def close(*args, **kwargs):
        try:
            await asyncio.wait_for(context.close(), 10)
        except Exception:
            pass
        try:
            await asyncio.wait_for(close_browser(*args, **kwargs), 15)
        except Exception:
            pass
    browser.close = close
    page = await context.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    return browser, context, page, errors


# Scenarios run side by side: each one's lines are kept together and printed when it
# ends (or crashes), so the output never interleaves.
import contextvars
SCENARIO_LINES = contextvars.ContextVar('scenario_lines', default=None)


def say(line):
    lines = SCENARIO_LINES.get()
    if lines is None:
        print(line)
    else:
        lines.append(line)


class Checks:
    """Collects pass/fail lines and prints a summary."""

    def __init__(self, title):
        self.title = title
        self.failed = []
        self.count = 0
        say(f'\n== {title} ==')

    def check(self, ok, label, detail=''):
        self.count += 1
        mark = 'PASS' if ok else 'FAIL'
        say(f'  [{mark}] {label}' + (f'  ({detail})' if detail else ''))
        if not ok:
            self.failed.append(label)
        return ok

    def done(self):
        say(f'-- {self.title}: {self.count - len(self.failed)}/{self.count} passed')
        return not self.failed
