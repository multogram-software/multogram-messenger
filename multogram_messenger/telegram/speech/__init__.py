"""Speech recognition on this computer.

Sound becomes text without leaving the machine: one library
(``transcribe.cpp``) runs the language pack the user downloaded once.

    catalog      the language packs on offer: what they understand, where they
                 come from, whose work they are
    store        downloads, checks and removes them
    library      where the recognition library is
    recognizer   runs one pack over one piece of sound
    sound        sound as the recogniser takes it, long recordings in pieces
    service      all of it together
    requests     the same as requests with plain answers
"""

from multogram_messenger.telegram.speech.requests import SpeechRequests
from multogram_messenger.telegram.speech.service import SpeechService

__all__ = [
    'SpeechRequests',
    'SpeechService',
]
