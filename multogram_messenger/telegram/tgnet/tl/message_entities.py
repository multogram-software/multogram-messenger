"""
Message entities -- decoding and HTML rendering.

Telegram messages carry their formatting as a sidecar
``Vector<MessageEntity>`` referencing offsets/lengths into the plain
``message`` string. This module:

  * describes the entities of such a vector as structured dicts ``{type,
    offset, length, ...extras}`` (offsets remain in UTF-16 code units, the
    units Telegram itself uses);
  * renders the (text, entities) pair into HTML that mirrors what
    https://core.telegram.org/api/entities specifies -- bold /
    italic / underline / strike / spoiler / code / pre / blockquote
    / text URL / inline mention / custom emoji.

The HTML output is safe to embed: every text segment is HTML-escaped
and entity attribute values are quote-escaped.

The renderer handles overlapping entities by closing and reopening
tags at boundaries so the output is always well-nested HTML, even
when the source ranges intersect (which Telegram allows).
"""

from __future__ import annotations

from typing import Any, Dict, Iterable, List, Optional, Tuple

from multogram_messenger.telegram.tgnet.tl.layouts import TLObject


# ----------------------------------------------------------------------
# Decoding
# ----------------------------------------------------------------------

# How each MessageEntity is named in the answers of the module.
_ENTITY_TYPES: Dict[str, str] = {
    "messageEntityUnknown": "unknown",
    "messageEntityMention": "mention",
    "messageEntityHashtag": "hashtag",
    "messageEntityBotCommand": "bot_command",
    "messageEntityUrl": "url",
    "messageEntityEmail": "email",
    "messageEntityBold": "bold",
    "messageEntityItalic": "italic",
    "messageEntityCode": "code",
    "messageEntityPhone": "phone",
    "messageEntityCashtag": "cashtag",
    "messageEntityUnderline": "underline",
    "messageEntityStrike": "strike",
    "messageEntityBankCard": "bank_card",
    "messageEntitySpoiler": "spoiler",
    "messageEntityPre": "pre",
    "messageEntityTextUrl": "text_url",
    "messageEntityMentionName": "mention_name",
    "messageEntityCustomEmoji": "custom_emoji",
    "messageEntityBlockquote": "blockquote",
    "messageEntityFormattedDate": "formatted_date",
    "messageEntityDiffInsert": "diff_insert",
    "messageEntityDiffDelete": "diff_delete",
    "messageEntityDiffReplace": "diff_replace",
    "messageEntityTonAddress": "ton_address",
}

# What an entity carries beside its range, under its TL name.
_ENTITY_EXTRAS = ("language", "url", "user_id", "document_id", "date",
                  "old_text")


def text_units(text: str) -> int:
    """The length of ``text`` in UTF-16 code units, what entity offsets
    count in."""
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def describe_entity(entity: TLObject,
                    units: int) -> Optional[Dict[str, Any]]:
    """One ``MessageEntity`` of a text ``units`` long; ``None`` for one this
    module has no name for, or whose range is not inside the text."""
    kind = _ENTITY_TYPES.get(entity.name)
    if kind is None or not entity.complete:
        return None
    offset, length = entity.get("offset"), entity.get("length")
    if not _valid_range(offset, length, units):
        return None
    described: Dict[str, Any] = {
        "type": kind, "offset": offset, "length": length,
    }
    if kind == "blockquote":
        described["collapsed"] = entity.flag("collapsed")
    for extra in _ENTITY_EXTRAS:
        if extra in entity:
            described[extra] = entity.get(extra)
    return described


def describe_entities(entities: Iterable[TLObject],
                      text: str) -> List[Dict[str, Any]]:
    """The entities of ``text`` that can be shown, in wire order."""
    units = text_units(text)
    described = (describe_entity(entity, units) for entity in entities)
    return [entity for entity in described if entity is not None]


def _valid_range(offset: int, length: int, text_cu_len: int) -> bool:
    return (
        offset >= 0 and length > 0
        and (offset + length) <= text_cu_len
    )


# ----------------------------------------------------------------------
# Rendering
# ----------------------------------------------------------------------

def render_html(text: str, entities: List[Dict[str, Any]]) -> str:
    """Render ``text`` plus its ``entities`` as well-formed HTML.

    Empty / falsy inputs produce an HTML-escaped copy of the text so
    the field is always usable. Overlapping entity ranges are split
    into segments where the active entity set is constant, with
    open/close tag streams emitted via a stack-walking algorithm so
    every element is properly nested.

    Plain text (no entities) round-trips through HTML escaping only,
    so callers can use the field as the canonical "renderable" form
    without checking for entity presence.
    """
    if not text:
        return ""
    if not entities:
        return _html_escape(text)

    # Map UTF-16 code unit indices to Python code-point indices so we
    # can slice the original ``str`` without re-encoding it.
    cu_to_cp = _build_cu_to_cp_map(text)

    valid: List[Dict[str, Any]] = []
    for ent in entities:
        cu_start = ent.get("offset", 0)
        cu_len = ent.get("length", 0)
        if cu_start < 0 or cu_len <= 0:
            continue
        cu_end = cu_start + cu_len
        if cu_end >= len(cu_to_cp):
            cu_end = len(cu_to_cp) - 1
        if cu_start >= len(cu_to_cp):
            continue
        cp_start = cu_to_cp[cu_start]
        cp_end = cu_to_cp[cu_end]
        if cp_end <= cp_start:
            continue
        annotated = dict(ent)
        annotated["_cp_start"] = cp_start
        annotated["_cp_end"] = cp_end
        annotated["_text"] = text[cp_start:cp_end]
        valid.append(annotated)

    if not valid:
        return _html_escape(text)

    # Boundaries: every position where the active entity set may change.
    boundaries: List[int] = sorted({0, len(text)}
                                   | {e["_cp_start"] for e in valid}
                                   | {e["_cp_end"] for e in valid})

    out: List[str] = []
    open_stack: List[Dict[str, Any]] = []  # currently open entities, outer first

    for i in range(len(boundaries) - 1):
        seg_start = boundaries[i]
        seg_end = boundaries[i + 1]

        # Active entities for this segment, sorted so outer (longer or
        # earlier-starting) entities open first. Tie-break by type name
        # so the output is deterministic.
        active = [e for e in valid
                  if e["_cp_start"] <= seg_start and e["_cp_end"] >= seg_end]
        active.sort(key=lambda e: (
            e["_cp_start"],
            -(e["_cp_end"] - e["_cp_start"]),
            e["type"],
        ))

        # Diff against the current stack: keep the longest matching
        # prefix, close everything above it (in reverse), then open
        # the missing tail.
        common = 0
        while (common < len(open_stack)
               and common < len(active)
               and open_stack[common] is active[common]):
            common += 1

        # Close from top of stack down to ``common``.
        for j in range(len(open_stack) - 1, common - 1, -1):
            out.append(_close_tag(open_stack[j]))
        del open_stack[common:]

        # Open the missing tail.
        for ent in active[common:]:
            out.append(_open_tag(ent))
            open_stack.append(ent)

        # Emit segment text (HTML-escaped).
        out.append(_html_escape(text[seg_start:seg_end]))

    # Close any tags still open at end-of-text.
    for j in range(len(open_stack) - 1, -1, -1):
        out.append(_close_tag(open_stack[j]))

    return "".join(out)


def _build_cu_to_cp_map(text: str) -> List[int]:
    """Build ``cu_to_cp[k]`` = code-point index that the k-th UTF-16
    code unit belongs to.

    Surrogate pairs (characters above U+FFFF) consume two code units
    but one code point, so both code units map to the same code-point
    index. The list ends with a sentinel equal to ``len(text)`` so
    callers can use ``cu_to_cp[offset + length]`` for the exclusive
    end position without a bounds check.
    """
    mapping: List[int] = []
    for cp_idx, ch in enumerate(text):
        mapping.append(cp_idx)
        if ord(ch) > 0xFFFF:
            mapping.append(cp_idx)  # low surrogate — same code point
    mapping.append(len(text))
    return mapping


# ----------------------------------------------------------------------
# Tag emitters
# ----------------------------------------------------------------------

# Simple inline entities: type → (open, close).
_SIMPLE_TAGS: Dict[str, Tuple[str, str]] = {
    "bold":      ("<b>", "</b>"),
    "italic":    ("<i>", "</i>"),
    "underline": ("<u>", "</u>"),
    "strike":    ("<s>", "</s>"),
    "code":      ("<code>", "</code>"),
    "spoiler":   ('<span class="tg-spoiler">', "</span>"),
}

# Entities rendered as a marker span with a class. Used for hashtag,
# cashtag, bot_command, phone, email, url-without-href, bank_card.
_MARKER_CLASSES: Dict[str, str] = {
    "hashtag":     "tg-hashtag",
    "cashtag":     "tg-cashtag",
    "bot_command": "tg-bot-command",
    "phone":       "tg-phone",
    "email":       "tg-email",
    "bank_card":   "tg-bank-card",
    "unknown":     "tg-entity",
}


def _open_tag(ent: Dict[str, Any]) -> str:
    typ = ent.get("type", "unknown")
    if typ in _SIMPLE_TAGS:
        return _SIMPLE_TAGS[typ][0]

    if typ == "pre":
        lang = ent.get("language") or ""
        if lang:
            return f'<pre><code class="language-{_attr_escape(lang)}">'
        return "<pre>"

    if typ == "blockquote":
        return ("<blockquote expandable>"
                if ent.get("collapsed") else "<blockquote>")

    if typ == "text_url":
        href = ent.get("url") or ""
        return f'<a href="{_attr_escape(href)}">'

    if typ == "url":
        # Auto-link: the visible text IS the URL.
        href = ent.get("_text") or ""
        return f'<a href="{_attr_escape(href)}">'

    if typ == "mention":
        # Visible text is "@username" — use t.me deep link as href.
        username = (ent.get("_text") or "").lstrip("@")
        return f'<a href="https://t.me/{_attr_escape(username)}">'

    if typ == "mention_name":
        user_id = int(ent.get("user_id", 0) or 0)
        return f'<a href="tg://user?id={user_id}">'

    if typ == "custom_emoji":
        document_id = int(ent.get("document_id", 0) or 0)
        return f'<tg-emoji emoji-id="{document_id}">'

    cls = _MARKER_CLASSES.get(typ, "tg-entity")
    return f'<span class="{cls}">'


def _close_tag(ent: Dict[str, Any]) -> str:
    typ = ent.get("type", "unknown")
    if typ in _SIMPLE_TAGS:
        return _SIMPLE_TAGS[typ][1]
    if typ == "pre":
        return "</code></pre>" if ent.get("language") else "</pre>"
    if typ == "blockquote":
        return "</blockquote>"
    if typ in ("text_url", "url", "mention", "mention_name"):
        return "</a>"
    if typ == "custom_emoji":
        return "</tg-emoji>"
    return "</span>"


# ----------------------------------------------------------------------
# Escaping
# ----------------------------------------------------------------------

# A minimal HTML text-content escaper. Module-local rather than
# pulling html.escape so we control quote handling explicitly.
_ESCAPE_TEXT = str.maketrans({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
})

_ESCAPE_ATTR = str.maketrans({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
})


def _html_escape(text: str) -> str:
    return text.translate(_ESCAPE_TEXT) if text else ""


def _attr_escape(value: str) -> str:
    return value.translate(_ESCAPE_ATTR) if value else ""
