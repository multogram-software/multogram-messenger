"""Speech to text and voice messages, without the language packs: what stands in
for the recognition library answers at once."""

import array
import base64
import hashlib
import http.server
import struct
import threading
import time
from types import SimpleNamespace

import pytest

from multogram_messenger import paths
from multogram_messenger.telegram.actions import media_cache
from multogram_messenger.telegram.speech import recognizer, store
from multogram_messenger.telegram.speech.catalog import PACKS
from multogram_messenger.telegram.speech.store import PackStore
from test_server import ask, serve, signed_in

SOUND = base64.b64encode(array.array('h', [0, 16384, -16384] * 1600).tobytes()).decode()


@pytest.fixture
def library(monkeypatch):
    """The recognition library, replaced."""
    heard = []

    class Session:
        def run(self, samples, **hint):
            heard.append((len(samples), hint))
            return SimpleNamespace(text='good morning')

        def cancel(self): pass
        def close(self): pass

    errors = {name: type(name, (Exception,), {}) for name in (
        'Aborted', 'OutputTruncated', 'InputTooShort', 'TranscribeError',
        'ModelFileNotFound', 'ModelLoadError')}
    model = SimpleNamespace(session=lambda n_threads: Session(), close=lambda: None)
    stand_in = SimpleNamespace(Model=lambda path, backend: model,
                               errors=SimpleNamespace(**errors))
    monkeypatch.setattr(recognizer.Recognizer, '_import',
                        lambda self: setattr(self, '_engine', stand_in) or stand_in)
    return heard


def test_speech_becomes_text(tmp_path, library):
    async def scenario(browser, url):
        ws = await signed_in(browser, url)
        status = (await ask(ws, 'web_speech_status'))['data']
        assert status['available'] and [p['state'] for p in status['packs']] == ['absent'] * 3
        piece = {'pack': 'asia', 'language': 'hi', 'sound': SOUND}
        refused = await ask(ws, 'web_speech_recognize', piece)
        assert refused['error']['code'] == 'SPEECH_PACK_MISSING' and not library

        pack = PACKS[1]
        paths.SPEECH_DIR.mkdir()
        with open(paths.SPEECH_DIR / pack.file, 'wb') as file:
            file.truncate(pack.size)
        assert (await ask(ws, 'web_speech_recognize', piece))['data']['text'] == 'good morning'
        assert library == [(4800, {'language': 'hi'})]
        assert (await ask(ws, 'web_speech_remove', {'pack': 'asia'}))['success']
        assert not (paths.SPEECH_DIR / pack.file).exists()
    serve(scenario, tmp_path)


def test_a_broken_download_goes_on(tmp_path, monkeypatch):
    content, asked = b'0123456789' * 100_000, []

    class Hub(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            asked.append(self.headers.get('Range'))
            start = int(asked[-1][6:-1]) if asked[-1] else 0
            self.send_response(206 if start else 200)
            self.send_header('Content-Length', str(len(content) - start))
            self.end_headers()
            self.wfile.write(content[start:] if start else content[:400_000])

        def log_message(self, *args): pass

    hub = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Hub)
    threading.Thread(target=hub.serve_forever, daemon=True).start()
    monkeypatch.setattr(store, '_PAUSES', (0, 0, 0))
    pack = SimpleNamespace(**{**vars(PACKS[0]), 'file': 'pack.gguf', 'size': len(content),
                              'sha256': hashlib.sha256(content).hexdigest(), 'page': '',
                              'url': f'http://127.0.0.1:{hub.server_address[1]}/pack'})
    packs = PackStore(tmp_path)
    packs.download(pack)
    for _ in range(500):
        if packs.ready(pack):
            break
        time.sleep(0.02)
    hub.shutdown()
    assert packs.path(pack).read_bytes() == content
    assert asked == [None, 'bytes=400000-']


def test_a_recorded_voice_is_sent_as_it_is(tmp_path, monkeypatch):
    def page(kind, position, number, packet):
        return (b'OggS' + struct.pack('<BBqIIIB', 0, kind, position, 1, number, 0, 1)
                + bytes([len(packet)]) + packet)

    monkeypatch.setattr(media_cache, '_convert_voice', None)       # would fail if called
    head = b'OpusHead' + struct.pack('<BBHIhB', 1, 1, 312, 48000, 0, 0)
    paths.use(tmp_path)
    paths.UPLOADS_DIR.mkdir()
    recording = paths.UPLOADS_DIR / 'voice.ogg'
    recording.write_bytes(page(2, 0, 0, head) + page(0, 0, 1, b'OpusTags' + bytes(8))
                          + page(4, 48000 * 7 + 312, 2, bytes(100)))
    waveform = bytes(range(63))
    sent = media_cache.MediaCache().get_voice(str(recording), waveform)
    assert sent == (recording.resolve(), 7, waveform)
