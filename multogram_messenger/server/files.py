"""Files between the page and the disk.

A browser gives a page the contents of a chosen file, never its path, while
sessions are opened from files and media is sent from files. So a chosen file
is copied into the messenger's own folder: a session and its ``.json`` into
``sessions``, where they stay, anything else into ``uploads``, which is emptied
on every launch. The page can read back only what is there: its uploads and
the downloads it asked for.
"""

from __future__ import annotations

import filecmp
import re
import shutil
import uuid
from pathlib import Path

from aiohttp import hdrs, web
from aiohttp.helpers import content_disposition_header

from multogram_messenger import paths

_SESSION_FILES = {'.session', '.json'}


def add_routes(app: web.Application) -> None:
    app.router.add_post('/files', upload)
    app.router.add_get('/files', read)
    app.router.add_get('/files/info', info)
    app.router.add_post('/files/reserve', reserve)


def empty_uploads() -> None:
    shutil.rmtree(paths.UPLOADS_DIR, ignore_errors=True)
    paths.private_dir(paths.UPLOADS_DIR)


async def upload(request: web.Request) -> web.Response:
    """Body: the file as is. ``name``: its name. ``kind=session`` keeps it."""
    name = safe_name(request.query.get('name', ''))
    keep = request.query.get('kind') == 'session'
    if keep and Path(name).suffix.lower() not in _SESSION_FILES:
        raise web.HTTPBadRequest(text='Only .session and .json files')
    target = _new_place(name)
    partial = target.with_name(target.name + '.part')
    try:
        with open(partial, 'wb') as out:
            async for chunk in request.content.iter_chunked(1 << 18):
                out.write(chunk)
        partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)
    if keep:
        target = _keep_session(target)
    return web.json_response({'path': str(target), 'name': target.name,
                              'size': target.stat().st_size})


async def reserve(request: web.Request) -> web.Response:
    """A place for a download that the page then reads with ``GET /files``."""
    target = _new_place(safe_name(request.query.get('name', '')))
    return web.json_response({'path': str(target), 'name': target.name})


async def read(request: web.Request) -> web.StreamResponse:
    path = Path(request.query.get('path', ''))
    if not paths.inside(path, paths.UPLOADS_DIR) or not path.is_file():
        raise web.HTTPNotFound()
    # Always a download: a file from a chat never opens as a page of ours.
    return web.FileResponse(path, headers={
        hdrs.CONTENT_TYPE: 'application/octet-stream',
        hdrs.CONTENT_DISPOSITION: content_disposition_header(
            'attachment', filename=path.name)})


async def info(request: web.Request) -> web.Response:
    """Whether a file is there: any session file (the user may type its path),
    otherwise only an uploaded one."""
    path = Path(request.query.get('path', '')).expanduser()
    allowed = path.suffix.lower() in _SESSION_FILES \
        or paths.inside(path, paths.UPLOADS_DIR)
    if not allowed or not path.is_file():
        return web.json_response({'exists': False})
    return web.json_response({'exists': True, 'size': path.stat().st_size,
                              'isFile': True, 'isDirectory': False})


def safe_name(name: str) -> str:
    """A file name and nothing else: no folders, no reserved characters."""
    name = re.split(r'[\\/]', name)[-1]
    name = re.sub(r'[<>:"|?*\x00-\x1f]', '_', name).strip(' .')
    stem, dot, suffix = name.rpartition('.')
    if re.fullmatch(r'(?i)(con|prn|aux|nul|com\d|lpt\d)', stem or name):
        name = '_' + name
    return name[-120:] or 'file'


def _new_place(name: str) -> Path:
    """A folder of its own for every file, so each one keeps its name."""
    return paths.private_dir(paths.UPLOADS_DIR / uuid.uuid4().hex[:12]) / name


def _keep_session(uploaded: Path) -> Path:
    """Move a session file among the sessions. The same file given twice stays
    one file; another one of the same name gets a number."""
    path, n = paths.SESSIONS_DIR / uploaded.name, 1
    while path.exists():
        if filecmp.cmp(path, uploaded, shallow=False):
            uploaded.unlink()
            return path
        n += 1
        path = path.with_name(f'{uploaded.stem}-{n}{uploaded.suffix}')
    shutil.move(uploaded, path)
    path.chmod(0o600)
    return path
