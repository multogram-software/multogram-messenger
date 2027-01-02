# PyInstaller: one folder with the application, no Python needed to run it.
#
#   pyinstaller packaging/messenger.spec

import sys
from importlib.util import find_spec
from pathlib import Path

from PyInstaller.utils.hooks import (
    collect_data_files, collect_dynamic_libs, collect_submodules,
)

ROOT = Path(SPECPATH).parent
PACKAGE = ROOT / 'multogram_messenger'
sys.path.insert(0, str(ROOT))
from multogram_messenger import APP_NAME, __version__

NAME = 'Multogram Messenger' if sys.platform in ('win32', 'darwin') else 'multogram-messenger'
ICON = {'win32': 'icon.ico', 'darwin': 'icon.icns'}.get(sys.platform)

# Speech to text opens its libraries by path. It runs on the processor: the
# video card library alone is three times the size of all the others. TinyASR
# is a module that wasmtime runs.
SPEECH = [(str(file), 'transcribe_cpp_native/_native')
          for file in Path(find_spec('transcribe_cpp_native').origin).parent.glob('_native/*')
          if 'vulkan' not in file.name and file.suffix != '.json']
SPEECH += collect_dynamic_libs('wasmtime', search_patterns=['*.dll', '*.dylib', '*.so'])

a = Analysis(
    [str(Path(SPECPATH) / 'start.py')],
    pathex=[str(ROOT)],
    binaries=SPEECH,
    datas=[(str(PACKAGE / 'web'), 'multogram_messenger/web'),
           (str(PACKAGE / 'standalone'), 'multogram_messenger/standalone'),
           (str(PACKAGE / 'layers' / '*.json'), 'multogram_messenger/layers'),
           (str(PACKAGE / 'tinyasr' / '*.wasm'), 'multogram_messenger/tinyasr'),
           (str(PACKAGE / 'tinyasr' / '*.gz'), 'multogram_messenger/tinyasr'),
           (str(PACKAGE / 'tinyasr' / 'LICENSE'), 'multogram_messenger/tinyasr'),
           (str(ROOT / 'LICENSE'), '.'), (str(ROOT / 'THIRD_PARTY.md'), '.'),
           *collect_data_files('tzdata')],
    # Request handlers import their modules when they are first needed, and
    # PyCryptodome does the same with its curves.
    hiddenimports=collect_submodules('multogram_messenger') + collect_submodules('Crypto.PublicKey') + [
        'tzdata', 'transcribe_cpp', 'transcribe_cpp_native', 'wasmtime'],
    excludes=['tkinter', 'numpy', 'pytest', '_pytest', 'setuptools',
              'IPython', 'jedi', 'pydantic', 'trio', 'rich', 'pygments'],
)
exe = EXE(
    PYZ(a.pure), a.scripts,
    exclude_binaries=True,
    name=NAME,
    console=False,
    upx=False,                  # packed executables look like malware to scanners
    icon=str(Path(SPECPATH) / ICON) if ICON else None,
)
folder = COLLECT(exe, a.binaries, a.datas, name=NAME, upx=False)

if sys.platform == 'darwin':
    BUNDLE(folder, name=f'{NAME}.app', icon=str(Path(SPECPATH) / ICON),
           bundle_identifier='com.multogram.messenger', version=__version__,
           info_plist={'CFBundleDisplayName': APP_NAME, 'LSUIElement': True})
