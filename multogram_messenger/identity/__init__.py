"""Who the messenger says it is when it connects to Telegram.

A connection introduces itself once, with ``initConnection``: an ``api_id``, a
device, a system and an application version. This package turns the ``.json``
kept beside a ``.session`` file into that introduction, and never makes one up:
a value the file does not state is asked for, not guessed.
"""
