"""What people download, out of what PyInstaller made: ``pack.py windows-x64``.

An archive for every system and, on Windows, an installer (setup.iss)."""

import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from multogram_messenger import __version__

target = ROOT / 'dist' / 'packed'
target.mkdir(parents=True, exist_ok=True)
archive = target / f'Multogram-Messenger-{__version__}-{sys.argv[1]}'

if sys.platform == 'darwin':
    # ditto keeps the links and rights an .app needs; zipfile does not.
    subprocess.run(['ditto', '-c', '-k', '--keepParent',
                    ROOT / 'dist' / 'Multogram Messenger.app', f'{archive}.zip'], check=True)
elif sys.platform == 'win32':
    shutil.make_archive(str(archive), 'zip', ROOT / 'dist', 'Multogram Messenger')
    compiler = shutil.which('ISCC') or Path(
        os.environ.get('ProgramFiles(x86)', ''), 'Inno Setup 6', 'ISCC.exe')
    subprocess.run([compiler, '/Qp', f'/DVersion={__version__}',
                    ROOT / 'packaging' / 'setup.iss'], check=True)
else:
    shutil.make_archive(str(archive), 'gztar', ROOT / 'dist', 'multogram-messenger')
print(*(p.name for p in target.iterdir()), sep='\n')
