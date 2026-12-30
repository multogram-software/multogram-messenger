"""
tgnet.tl
========

TL serialization layer — Telethon-style architecture.

Structure:
  - ``schema``:     Central constructor ID registry
  - ``types``:      TL type definitions (JSON, CodeSettings, etc.)
  - ``functions``:  RPC method builders organized by namespace
  - ``parsers``:    Response parsers
  - ``primitives``: Wire-format helpers (TL, TLReader, RawTL)
  - ``post_auth``:  Ordered request sequences

Quick imports::

    from tgnet.tl import schema
    from tgnet.tl.types import CodeSettings, JsonObject
    from tgnet.tl.functions.auth import SendCode, SignIn
    from tgnet.tl.functions import InvokeWithLayer, InitConnection
    from tgnet.tl.parsers import parse_auth_sent_code, find_config_in_response
"""


# Re-export for backward compatibility and convenience
