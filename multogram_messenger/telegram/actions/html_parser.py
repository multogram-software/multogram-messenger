"""
HTML-to-MessageEntity parser for Telegram formatting.

Converts Telegram HTML -- the Bot API "HTML style" tag set the message
editors produce, which is also what the message parser renders the text of
a received message as -- into plain text + TL-serialized
Vector<MessageEntity> bytes for the send methods.

Supported tags:
  <b>, <strong>                            — bold
  <i>, <em>                                — italic
  <u>, <ins>                               — underline
  <s>, <strike>, <del>                     — strikethrough
  <tg-spoiler>, <span class="tg-spoiler">  — spoiler
  <code>                                   — monospace (inline code)
  <pre>, <pre><code class="language-x">    — pre-formatted block (its language)
  <blockquote>, <blockquote expandable>    — quote (collapsed when expandable)
  <a href="...">                           — text link
  <tg-emoji emoji-id="...">                — custom emoji
  <br>                                     — line break
Any other tag (the marker spans of hashtags, phone numbers, ...) adds no
entity; its text is kept.

Entity offsets and lengths are counted in UTF-16 code units, the way
Telegram counts them: a character outside the Basic Multilingual Plane (most
emoji) is two.
"""

from __future__ import annotations

import re
from html.parser import HTMLParser
from typing import Dict, List, Optional, Tuple

from multogram_messenger.telegram.tgnet.tl.primitives import TL

# MessageEntity constructor IDs
_ENTITY_BOLD = 0xBD610BC9
_ENTITY_ITALIC = 0x826F8B60
_ENTITY_UNDERLINE = 0x9C4E7E8B
_ENTITY_STRIKE = 0xBF0693D4
_ENTITY_CODE = 0x28A20571
_ENTITY_PRE = 0x73924BE0
_ENTITY_TEXT_URL = 0x76A6D327
_ENTITY_SPOILER = 0x32CA960F
_ENTITY_BLOCKQUOTE = 0xF1CCAAAC
_ENTITY_CUSTOM_EMOJI = 0xC8CF05F8

# Tags whose entity carries nothing but its range.
_TAG_MAP = {
    "b": _ENTITY_BOLD,
    "strong": _ENTITY_BOLD,
    "i": _ENTITY_ITALIC,
    "em": _ENTITY_ITALIC,
    "u": _ENTITY_UNDERLINE,
    "ins": _ENTITY_UNDERLINE,
    "s": _ENTITY_STRIKE,
    "strike": _ENTITY_STRIKE,
    "del": _ENTITY_STRIKE,
    "code": _ENTITY_CODE,
    "pre": _ENTITY_PRE,
    "tg-spoiler": _ENTITY_SPOILER,
}

_SPOILER_CLASS = "tg-spoiler"
_LANGUAGE_CLASS_PREFIX = "language-"

# A character reference: &amp; &lt; &#8212; &#x2014; ...
_CHARACTER_REFERENCE = re.compile(r"&(?:#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);")


def _utf16_units(text: str) -> int:
    """The length of ``text`` in UTF-16 code units."""
    return len(text.encode("utf-16-le")) // 2


class _Entity:
    __slots__ = ("constructor", "offset", "length", "url", "language",
                 "document_id", "collapsed")

    def __init__(self, constructor: int, offset: int, length: int = 0,
                 url: str = "", language: str = "", document_id: int = 0,
                 collapsed: bool = False):
        self.constructor = constructor
        self.offset = offset
        self.length = length
        self.url = url
        self.language = language
        self.document_id = document_id
        self.collapsed = collapsed

    def serialize(self) -> bytes:
        """Serialize to TL MessageEntity bytes."""
        if self.constructor == _ENTITY_TEXT_URL:
            # messageEntityTextUrl#76a6d327: offset:int length:int url:string
            return (TL.int32(self.constructor)
                    + TL.int32(self.offset)
                    + TL.int32(self.length)
                    + TL.string(self.url))
        if self.constructor == _ENTITY_PRE:
            # messageEntityPre#73924be0: offset:int length:int language:string
            return (TL.int32(self.constructor)
                    + TL.int32(self.offset)
                    + TL.int32(self.length)
                    + TL.string(self.language))
        if self.constructor == _ENTITY_CUSTOM_EMOJI:
            # messageEntityCustomEmoji#c8cf05f8: offset:int length:int
            # document_id:long
            return (TL.int32(self.constructor)
                    + TL.int32(self.offset)
                    + TL.int32(self.length)
                    + TL.int64(self.document_id))
        if self.constructor == _ENTITY_BLOCKQUOTE:
            # messageEntityBlockquote#f1ccaaac: flags:#
            # collapsed:flags.0?true offset:int length:int
            return (TL.int32(self.constructor)
                    + TL.int32(1 if self.collapsed else 0)
                    + TL.int32(self.offset)
                    + TL.int32(self.length))
        # Most entities: constructor + offset:int + length:int
        return (TL.int32(self.constructor)
                + TL.int32(self.offset)
                + TL.int32(self.length))


class _HTMLToEntities(HTMLParser):
    """Stateful HTML parser that collects plain text and entity positions."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.entities: List[_Entity] = []
        self._parts: List[str] = []
        # Length of the text collected so far, in UTF-16 code units.
        self._units = 0
        # Every open element: its tag and the entity it opened (None for a
        # tag that adds no entity), innermost last.
        self._open: List[Tuple[str, Optional[_Entity]]] = []

    @property
    def text(self) -> str:
        return "".join(self._parts)

    def handle_starttag(self, tag: str, attrs: list):
        tag = tag.lower()
        if tag == "br":
            self._append("\n")
            return
        self._open.append((tag, self._entity_for(tag, dict(attrs))))

    def handle_startendtag(self, tag: str, attrs: list):
        if tag.lower() == "br":
            self._append("\n")

    def handle_endtag(self, tag: str):
        tag = tag.lower()
        for i in range(len(self._open) - 1, -1, -1):
            if self._open[i][0] == tag:
                self._finish(self._open.pop(i)[1])
                break

    def handle_data(self, data: str):
        self._append(data)

    def close(self):
        super().close()
        # A tag left open runs to the end of the text.
        while self._open:
            self._finish(self._open.pop()[1])

    def _append(self, text: str) -> None:
        self._parts.append(text)
        self._units += _utf16_units(text)

    def _finish(self, entity: Optional[_Entity]) -> None:
        if entity is None:
            return
        entity.length = self._units - entity.offset
        if entity.length > 0:
            self.entities.append(entity)

    def _entity_for(self, tag: str,
                    attrs: Dict[str, Optional[str]]) -> Optional[_Entity]:
        """The entity an opening tag starts, or None when it starts none."""
        offset = self._units
        if tag == "a":
            return _Entity(_ENTITY_TEXT_URL, offset,
                           url=attrs.get("href") or "")
        if tag == "span":
            classes = (attrs.get("class") or "").split()
            return (_Entity(_ENTITY_SPOILER, offset)
                    if _SPOILER_CLASS in classes else None)
        if tag == "blockquote":
            return _Entity(_ENTITY_BLOCKQUOTE, offset,
                           collapsed="expandable" in attrs)
        if tag == "tg-emoji":
            try:
                document_id = int(attrs.get("emoji-id") or 0)
            except ValueError:
                document_id = 0
            return (_Entity(_ENTITY_CUSTOM_EMOJI, offset,
                            document_id=document_id)
                    if document_id else None)
        if tag == "code" and self._open and self._open[-1][0] == "pre":
            # <pre><code class="language-x">: the code names the block's
            # language and is no entity of its own.
            block = self._open[-1][1]
            cls = attrs.get("class") or ""
            if block is not None and cls.startswith(_LANGUAGE_CLASS_PREFIX):
                block.language = cls[len(_LANGUAGE_CLASS_PREFIX):]
            return None
        constructor = _TAG_MAP.get(tag)
        return _Entity(constructor, offset) if constructor else None


def contains_html(text: str) -> bool:
    """Whether ``text`` carries Telegram HTML: a tag, or a character
    reference (``&amp;``, ``&lt;``, ``&#8212;``, ...).

    A text of a send action with HTML parsing on is read as HTML only when
    it carries some -- a plain text passes as it is. A text with nothing to
    format but an escaped character (``Q&amp;A``, ``a &lt; b`` -- what an
    editor or a formatter writes for ``Q&A`` and ``a < b``) is HTML too:
    sent as plain text it showed the reference instead of the character.
    """
    if not text:
        return False
    if "<" in text and ">" in text:
        return True
    return _CHARACTER_REFERENCE.search(text) is not None


def parse_html_to_entities(html_text: str) -> Tuple[str, Optional[bytes]]:
    """Parse HTML-formatted text into plain text and serialized entities.

    Args:
        html_text: Text with HTML formatting tags.

    Returns:
        Tuple of (plain_text, entities_bytes).
        entities_bytes is a serialized TL Vector<MessageEntity> or None
        if no entities were found.
    """
    parser = _HTMLToEntities()
    parser.feed(html_text)
    parser.close()

    if not parser.entities:
        return (parser.text, None)

    # Serialize as Vector<MessageEntity>, in the order of the text (an
    # enclosing entity before the ones it encloses).
    ordered = sorted(parser.entities, key=lambda e: (e.offset, -e.length))
    entities_bytes = TL.vector([e.serialize() for e in ordered])

    return (parser.text, entities_bytes)
