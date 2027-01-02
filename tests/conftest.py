"""Tests keep their data in a folder of their own, never in the user's, and
ask nothing of the internet.

Set before anything of the package is imported: some modules read the paths
once.
"""

import atexit
import functools
import os
import shutil
import tempfile

import pytest

_DATA = tempfile.mkdtemp(prefix='messenger-tests-')
atexit.register(shutil.rmtree, _DATA, ignore_errors=True)
os.environ['MULTOGRAM_MESSENGER_DATA'] = _DATA


@pytest.fixture(autouse=True)
def no_internet(monkeypatch):
    """The look for new versions finds nobody."""
    from multogram_messenger import repository

    @functools.wraps(repository.ask)
    def ask(*_, **__):
        raise OSError('tests have no network')
    monkeypatch.setattr(repository, 'ask', ask)
