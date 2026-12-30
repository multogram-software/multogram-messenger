"""What can go wrong, as codes an interface has words for."""

from __future__ import annotations


class SpeechError(Exception):
    """``code`` is one of:

    ``SPEECH_UNAVAILABLE``      the recognition library is missing or refuses to load
    ``SPEECH_PACK_UNKNOWN``     no such language pack
    ``SPEECH_LANGUAGE_UNKNOWN`` no pack understands the language
    ``SPEECH_PACK_MISSING``     the pack is not downloaded
    ``SPEECH_PACK_BROKEN``      the pack is damaged and has to be downloaded again
    ``SPEECH_DOWNLOAD_FAILED``  the pack could not be downloaded
    ``SPEECH_BAD_AUDIO``        the sound is empty, too long or not in the format
    ``SPEECH_CANCELLED``        stopped by whoever asked
    ``SPEECH_FAILED``           the library gave up
    """

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
