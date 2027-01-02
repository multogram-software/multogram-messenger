"""Speech recognition on this computer.

Sound becomes text without leaving the machine: a library runs the language
pack the user downloaded once. The packs here are those of ``transcribe.cpp``;
the package ``tinyasr`` brings its own, and what runs them.

    catalog      the language packs on offer: what they understand, where they
                 come from, whose work they are
    store        downloads, checks and removes them
    library      where the recognition library is
    recognizer   runs one pack over one piece of sound
    runtime      what runs a pack: models of another kind bring their own
    transcribe   ... the one of transcribe.cpp
    sound        sound as the recogniser takes it, long recordings in pieces
    service      all of it together
    requests     the same as requests with plain answers
"""

from multogram_messenger.telegram.speech.catalog import PACKS
from multogram_messenger.telegram.speech.requests import SpeechRequests
from multogram_messenger.telegram.speech.service import SpeechService

__all__ = [
    'PACKS',
    'SpeechRequests',
    'SpeechService',
]
