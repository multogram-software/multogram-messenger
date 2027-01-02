"""``multogram-messenger``: start the server and open the messenger."""

from __future__ import annotations

import argparse
import asyncio
import logging
import os
import signal
import socket
import sys
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any, Dict, List, Optional

from multogram_messenger import APP_NAME, __version__, paths

DEFAULT_PORT = 8710
#: Seconds the page has to come back after an update before a window is opened.
RETURN = 10


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog='multogram-messenger', description=APP_NAME)
    parser.add_argument('--port', type=int, default=int(
        os.environ.get('MULTOGRAM_MESSENGER_PORT') or 0),
        help=f'port to listen on (default: {DEFAULT_PORT}, or a free one)')
    parser.add_argument('--host', default='127.0.0.1',
                        help='address to listen on; anything but this computer '
                             'needs --token')
    parser.add_argument('--allow-host', action='append', default=[], metavar='NAME',
                        help='another name the server is opened by')
    parser.add_argument('--token', default=os.environ.get('MULTOGRAM_MESSENGER_TOKEN'),
                        help='fixed access token (default: a new one every launch)')
    parser.add_argument('--data', help='folder for sessions and cache')
    parser.add_argument('--no-window', action='store_true',
                        help='only print the address')
    parser.add_argument('--quit', action='store_true',
                        help='close the messenger that is running')
    parser.add_argument('--verbose', action='store_true', help='detailed log')
    # A new version starts itself with it to take the place of an old one
    # (updates/handover.py).
    parser.add_argument('--replace', metavar='PROGRAM', help=argparse.SUPPRESS)
    parser.add_argument('--version', action='version',
                        version=f'{APP_NAME} {__version__}')
    args = parser.parse_args(argv)
    if args.host not in ('127.0.0.1', 'localhost', '::1') and len(args.token or '') < 16:
        parser.error('listening beyond this computer needs --token of 16 characters '
                     'or more: whoever opens the page gets your accounts')
    return args


def choose_port(host: str, wanted: int, another: bool = False) -> int:
    """The port asked for, else the usual one, else any free one.

    Args:
        another: Whether any port is better than none when ``wanted`` is taken.
    """
    family = socket.AF_INET6 if ':' in host else socket.AF_INET
    usual = [DEFAULT_PORT, 0]
    for port in ([wanted, *(usual if another else [])] if wanted else usual):
        with socket.socket(family, socket.SOCK_STREAM) as probe:
            if os.name == 'posix':
                # As the server itself does: else the port counts as taken for
                # a minute after the messenger is closed, and another port
                # means another address, without the settings of the page.
                probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe.bind((host, port))
                return probe.getsockname()[1]
            except OSError:
                continue
    raise SystemExit(f'Port {wanted} is taken, choose another with --port')


def started_with(args: argparse.Namespace, port: int) -> List[str]:
    """The options that start the same messenger again, its token excepted:
    other programs can see them."""
    return ['--host', args.host, '--port', str(port),
            *(part for name in args.allow_host for part in ('--allow-host', name)),
            *(['--verbose'] if args.verbose else [])]


def resumed_args(told: Dict[str, Any]) -> argparse.Namespace:
    """The options of the version that was replaced by this one."""
    token = ['--token', str(told['token'])] if told.get('token') else []
    try:
        return parse_args([*map(str, told.get('options') or ()), *token])
    except (SystemExit, TypeError):                 # one of them is gone since
        return parse_args(token)


async def run(args: argparse.Namespace, told: Dict[str, Any]) -> None:
    """
    Args:
        told: What the version before this one left (``updates.handover``),
            empty at a usual start.
    """
    # Imported here: --help and --version need none of it.
    from multogram_messenger.messenger.service import MessengerService
    from multogram_messenger.server.access import PARAMETER, Access
    from multogram_messenger.server.app import Server
    from multogram_messenger import running
    from multogram_messenger.updates import handover
    from multogram_messenger.window import open_window

    already = await asyncio.to_thread(running.address)
    if already:
        print(f'{APP_NAME} is already running\n\n  {already}', flush=True)
        if not args.no_window:
            open_window(already)
        return

    port = choose_port(args.host, args.port, another=bool(told))
    access = Access(port, args.token, args.allow_host)
    service = MessengerService(
        failed_update=bool(told) and told.get('version') != __version__)
    server = Server(args.host, port, access, service)
    if not args.no_window:
        handover.remember(started_with(args, port), access.token)
    await server.start()
    name = '127.0.0.1' if args.host in ('0.0.0.0', '::') else args.host
    origin = f'http://[{name}]:{port}' if ':' in name else f'http://{name}:{port}'
    address = f'{origin}/?{PARAMETER}={access.token}'
    running.announce(origin, address)
    print(f'{APP_NAME} {__version__}\n\n  {address}\n\nCtrl+C to stop', flush=True)

    stopped = asyncio.Event()
    loop = asyncio.get_running_loop()
    for number in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(number, stopped.set)
        except NotImplementedError:                 # Windows
            signal.signal(number,
                          lambda *_: loop.call_soon_threadsafe(stopped.set))
    waits = [asyncio.create_task(stopped.wait()),
             asyncio.create_task(server.asked_to_quit.wait())]
    if not args.no_window:
        # After an update the page that asked for it is still open and returns.
        if not (told and await server.somebody_came(RETURN)):
            await asyncio.to_thread(open_window, address)
        # Like any application, it ends when its window is closed.
        waits.append(asyncio.create_task(server.everyone_left()))
    try:
        await asyncio.wait(waits, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for wait in waits:
            wait.cancel()
        try:
            await server.stop()
        finally:
            running.withdraw()


def set_up_log(verbose: bool) -> None:
    """The log goes to the console and to a file: the application built for
    Windows has no console."""
    paths.ensure_data_dirs()
    outputs = [RotatingFileHandler(paths.DATA_DIR / 'messenger.log', maxBytes=1 << 20,
                                   backupCount=1, encoding='utf-8')]
    if sys.stderr is not None:
        outputs.append(logging.StreamHandler())
    logging.basicConfig(level=logging.WARNING, handlers=outputs,
                        format='%(asctime)s %(levelname)s %(name)s: %(message)s')
    logging.getLogger('multogram_messenger').setLevel(
        logging.DEBUG if verbose else logging.INFO)


def main(argv: Optional[List[str]] = None) -> int:
    told = {}
    if not (sys.argv[1:] if argv is None else argv):
        from multogram_messenger.updates import handover
        told = handover.resumed()
    args = resumed_args(told) if told else parse_args(argv)
    if args.data:
        os.environ[paths.DATA_ENV] = args.data
        paths.use(args.data)
    if args.quit:
        from multogram_messenger import running
        return 0 if running.close() else 1
    set_up_log(args.verbose)
    if args.replace:
        from multogram_messenger.updates import handover
        return handover.replace(Path(args.replace))
    try:
        asyncio.run(run(args, told))
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == '__main__':
    sys.exit(main())
