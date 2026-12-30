"""
tgnet.tl.layouts
================

Reads TL objects by the published schema (:mod:`tgnet.tl.published`).

An object of an answer is a constructor id and the fields its form declares,
one after another with nothing between them: to find the tenth field a reader
must know the exact length of the nine before it, nested objects included.
The published schema says that for every form of every spoken layer, so any
object is walked exactly -- a parser asks for a field by name::

    message = read_object(data, offset)
    message.name                      # "message"
    message.get("message")            # its text
    message.get("views")              # None when the flag is not set
    message.get("replies").get("max_id")
    message.end                       # where the next object begins

:func:`skip_object` steps over an object nothing is wanted from.

A constructor the schema does not have (the session speaks a layer newer than
this client's schema) ends the walk there: the length of the rest is unknown.
:func:`skip_object` then raises :class:`UnreadableObject`, and
:func:`read_object` returns the object with ``complete`` set to ``False`` and
the fields before that one. What lies behind it is found rather than walked
to: :meth:`TLObject.recover` goes on from the next field that is itself an
object, and :meth:`TLObject.items` from the next item of a vector.
"""

from __future__ import annotations

from struct import Struct, error as StructError
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple

from multogram_messenger.telegram.tgnet.tl import published
from multogram_messenger.telegram.tgnet.tl.primitives import (
    BOOL_TRUE_CID, VECTOR_MAGIC,
)

_UINT = Struct("<I").unpack_from
_INT = Struct("<i").unpack_from
_LONG = Struct("<q").unpack_from
_DOUBLE = Struct("<d").unpack_from

# How a type lies on the wire: (operation, argument).
_FIXED = 0      # argument: number of bytes
_BYTES = 1      # a length-prefixed, padded string
_OBJECT = 2     # a boxed object
_VECTOR = 3     # argument: the kind of an item; the vector is boxed
_BARE_VECTOR = 4
_FLAGS = 5      # a flag word

_SCALARS = {
    "int": (_FIXED, 4), "long": (_FIXED, 8), "double": (_FIXED, 8),
    "int128": (_FIXED, 16), "int256": (_FIXED, 32), "Bool": (_FIXED, 4),
    "string": (_BYTES, 0), "bytes": (_BYTES, 0),
}

_Kind = Tuple[int, Any]

# Whether an object found by its constructor is one the caller can use.
Accept = Callable[["TLObject"], bool]

# Objects of the schema nest a few levels deep; text blocks may nest further.
_MAX_DEPTH = 120


class UnreadableObject(ValueError):
    """The bytes at ``offset`` are not an object of the published schema."""

    def __init__(self, reason: str, offset: int):
        super().__init__(f"{reason} at {offset}")
        self.offset = offset


class _Field:
    """One field of a form: its name, declared type and wire kind, and the
    flag bit it is present under (``mask`` 0 for an unconditional one)."""

    __slots__ = ("name", "type", "kind", "word", "mask")

    def __init__(self, name: str, kind_name: str, kind: Optional[_Kind],
                 word: int, mask: int):
        self.name = name
        self.type = kind_name
        self.kind = kind          # None for a ``true`` flag: no bytes
        self.word = word
        self.mask = mask


class _Layout:
    """The fields of one form, and the steps that pass over them."""

    __slots__ = ("id", "name", "type", "fields", "steps")

    def __init__(self, form: "published.Form"):
        self.id = form.id
        self.name = form.name
        self.type = form.type
        words: List[str] = []
        fields: List[_Field] = []
        for name, declared in form.params:
            if declared == "#":
                words.append(name)
                fields.append(_Field(name, "#", (_FLAGS, 0), 0, 0))
                continue
            word, mask = 0, 0
            if "?" in declared:
                condition, declared = declared.split("?", 1)
                flags, _, bit = condition.partition(".")
                word, mask = words.index(flags), 1 << int(bit)
            fields.append(_Field(
                name, declared,
                None if declared == "true" else _kind_of(declared),
                word, mask))
        self.fields = tuple(fields)
        self.steps = _steps(fields)


def _kind_of(declared: str) -> _Kind:
    """The wire kind of a declared type."""
    scalar = _SCALARS.get(declared)
    if scalar is not None:
        return scalar
    if declared.startswith("Vector<"):
        return (_VECTOR, _kind_of(declared[7:-1]))
    if declared.startswith("vector<"):
        return (_BARE_VECTOR, _kind_of(declared[7:-1]))
    return (_OBJECT, 0)


def _steps(fields: List[_Field]) -> Tuple[Tuple[int, int, int, Any], ...]:
    """``(word, mask, operation, argument)`` for each field that takes bytes,
    neighbours of a known length under the same condition joined into one."""
    steps: List[Tuple[int, int, int, Any]] = []
    for field in fields:
        if field.kind is None:
            continue
        operation, argument = field.kind
        if operation == _FIXED and steps:
            word, mask, last, length = steps[-1]
            if (last == _FIXED and mask == field.mask
                    and (not mask or word == field.word)):
                steps[-1] = (word, mask, _FIXED, length + argument)
                continue
        steps.append((field.word, field.mask, operation, argument))
    return tuple(steps)


_layouts: Dict[int, _Layout] = {}


def _layout(cid: int) -> Optional[_Layout]:
    layout = _layouts.get(cid)
    if layout is None:
        form = published.CONSTRUCTORS.get(cid)
        if form is None:
            return None
        layout = _layouts[cid] = _Layout(form)
    return layout


def name_of(cid: int) -> Optional[str]:
    """The TL name of the constructor ``cid``, or ``None``."""
    layout = _layout(cid)
    return layout.name if layout else None


# ---------------------------------------------------------------------
# Passing over
# ---------------------------------------------------------------------

def _pass(data: bytes, pos: int, operation: int, argument: Any,
          depth: int) -> int:
    """The offset after a value of the given kind at ``pos``."""
    if operation == _FIXED:
        return pos + argument
    if operation == _BYTES:
        length = data[pos]
        if length < 254:
            return pos + ((length + 4) & ~3)
        if length == 254:
            length = int.from_bytes(data[pos + 1:pos + 4], "little")
            return pos + 4 + ((length + 3) & ~3)
        raise UnreadableObject("not a string", pos)
    if operation == _OBJECT:
        return _pass_object(data, pos, depth + 1)
    if operation == _VECTOR:
        if _UINT(data, pos)[0] != VECTOR_MAGIC:
            raise UnreadableObject("not a vector", pos)
        pos += 4
    count = _UINT(data, pos)[0]
    pos += 4
    item, item_argument = argument
    # The shortest value takes four bytes, so a longer count is not one.
    if count * 4 > len(data) - pos:
        raise UnreadableObject("not a vector length", pos - 4)
    if item == _FIXED:
        return pos + count * item_argument
    for _ in range(count):
        pos = _pass(data, pos, item, item_argument, depth)
    return pos


def _pass_object(data: bytes, pos: int, depth: int) -> int:
    """The offset after the boxed object at ``pos``."""
    cid = _UINT(data, pos)[0]
    layout = _layouts.get(cid) or _layout(cid)
    if layout is None:
        raise UnreadableObject(f"unknown constructor {cid:08x}", pos)
    if depth > _MAX_DEPTH:
        raise UnreadableObject("objects nested too deep", pos)
    pos += 4
    words: List[int] = []
    for word, mask, operation, argument in layout.steps:
        if mask and not words[word] & mask:
            continue
        if operation == _FIXED:
            pos += argument
        elif operation == _FLAGS:
            words.append(_UINT(data, pos)[0])
            pos += 4
        else:
            pos = _pass(data, pos, operation, argument, depth)
    return pos


# ---------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------

class TLObject:
    """An object of an answer, its fields by name.

    Attributes:
        id, name, type: The constructor's id and TL name, and its type.
        start, end: Where the object lies in the buffer. ``end`` of an
            incomplete object is the furthest offset read.
        complete: Whether every field was walked.
    """

    __slots__ = ("_data", "_layout", "_spans", "_unread", "_words", "_next",
                 "start", "end", "complete")

    def __init__(self, data: bytes, layout: _Layout, start: int):
        self._data = data
        self._layout = layout
        self._spans: Dict[str, Tuple[int, int, _Field]] = {}
        # The fields the walk stopped at, with where each begins.
        self._unread: Dict[str, Tuple[int, _Field]] = {}
        self._words: List[int] = []
        self._next = 0
        self.start = start
        self.end = start
        self.complete = False
        self.complete = self._walk(0, start + 4)

    def _walk(self, index: int, pos: int) -> bool:
        """Walk the fields from number ``index``, the first of them at
        ``pos``; whether the last one was reached."""
        data, spans, words = self._data, self._spans, self._words
        limit = len(data)
        fields = self._layout.fields
        for number in range(index, len(fields)):
            field = fields[number]
            if field.mask and not words[field.word] & field.mask:
                continue
            if field.kind is None:
                spans[field.name] = (pos, pos, field)
                continue
            operation, argument = field.kind
            self.end = pos
            try:
                if operation == _FLAGS:
                    words.append(_UINT(data, pos)[0])
                    end = pos + 4
                else:
                    end = _pass(data, pos, operation, argument, 0)
            except (IndexError, StructError, UnreadableObject):
                end = limit + 1
            if end > limit:
                self._unread[field.name] = (pos, field)
                self._next = number + 1
                return False
            spans[field.name] = (pos, end, field)
            pos = end
        self.end = pos
        self._next = len(fields)
        return True

    def recover(self) -> "TLObject":
        """Read on past the fields the walk stopped at.

        The next field that is an object (or a vector of them) is looked for
        by its type, and the walk goes on from it. The fields in between and
        the unreadable ones stay out. Nothing to do for a complete object.
        """
        fields = self._layout.fields
        while self._next < len(fields):
            field = fields[self._next]
            if field.kind is not None and field.kind[0] == _FLAGS:
                break       # which fields follow is not known without it
            present = not field.mask or self._words[field.word] & field.mask
            found = None
            if present and field.kind is None:
                self._spans[field.name] = (self.end, self.end, field)
            elif present and field.kind == (_OBJECT, 0):
                item = find_object(self._data, self.end, field.type)
                found = None if item is None else item.start
            elif present and field.kind == (_VECTOR, (_OBJECT, 0)):
                found = _find_vector(self._data, self.end, field.type[7:-1])
            if found is None:
                self._next += 1
            elif self._walk(self._next, found):
                break
        return self

    @property
    def id(self) -> int:
        return self._layout.id

    @property
    def name(self) -> str:
        return self._layout.name

    @property
    def type(self) -> str:
        return self._layout.type

    def __contains__(self, field: object) -> bool:
        """Whether the object carries ``field`` (a set ``true`` flag does)
        and it was read whole."""
        return field in self._spans

    def unread(self, field: str) -> Optional[int]:
        """The constructor id at ``field`` when the walk stopped at it;
        ``None`` for a field that was read or is not carried."""
        found = self._unread.get(field)
        if found is None or found[0] + 4 > len(self._data):
            return None
        return _UINT(self._data, found[0])[0]

    def unread_at(self, field: str) -> Optional[int]:
        """Where ``field`` begins when the walk stopped at it, else ``None``."""
        found = self._unread.get(field)
        return None if found is None else found[0]

    def fields(self) -> Iterator[str]:
        """The names of the fields the object carries."""
        return iter(self._spans)

    def get(self, field: str, default: Any = None) -> Any:
        """The value of ``field``, or ``default`` when it is not carried.

        ``int`` / ``long`` / ``#`` are ints, ``string`` a ``str``, ``bytes``
        and the wide integers ``bytes``, ``Bool`` and ``true`` a ``bool``, a
        vector a list, and an object a :class:`TLObject`.

        A field the walk stopped at gives what can be read of it: an
        incomplete object, or the items of a vector that are readable.
        """
        span = self._spans.get(field)
        if span is None:
            return self._partial(field, default)
        pos, _end, form = span
        if form.kind is None:
            return True
        if form.type == "#":
            return _UINT(self._data, pos)[0]
        return _value(self._data, pos, form.type, form.kind)[0]

    def _partial(self, field: str, default: Any) -> Any:
        found = self._unread.get(field)
        if found is None:
            return default
        pos, form = found
        if form.kind == (_OBJECT, 0):
            item = read_object(self._data, pos)
            return default if item is None else item
        if form.kind == (_VECTOR, (_OBJECT, 0)):
            return read_items(self._data, pos, form.type[7:-1])
        return default

    def items(self, field: str,
              accept: Optional[Accept] = None) -> List["TLObject"]:
        """The objects of the vector ``field``; empty when it is not carried.
        See :func:`read_items` for what an unreadable item leaves."""
        span = self._spans.get(field)
        if span is not None:
            return self.get(field)
        found = self._unread.get(field)
        if found is None or found[1].kind != (_VECTOR, (_OBJECT, 0)):
            return []
        return read_items(self._data, found[0], found[1].type[7:-1], accept)

    def declared(self, field: str) -> str:
        """The TL type the form declares for ``field``, which the object
        carries; ``""`` for one it does not."""
        found = self._spans.get(field) or self._unread.get(field)
        return "" if found is None else found[-1].type

    def holding(self, type_name: str) -> List[str]:
        """The carried fields that hold an object of the type ``type_name``,
        or a vector of them."""
        wanted = (type_name, f"Vector<{type_name}>")
        return [field for field in (*self._spans, *self._unread)
                if self.declared(field) in wanted]

    def flag(self, field: str) -> bool:
        """Whether the ``true`` flag ``field`` is set."""
        return field in self._spans

    def flags(self) -> Dict[str, bool]:
        """Every ``true`` flag the form declares, and whether it is set."""
        return {field.name: field.name in self._spans
                for field in self._layout.fields if field.kind is None}

    def raw(self, field: str) -> bytes:
        """The bytes of ``field`` as they lie on the wire; empty when it is
        not carried."""
        span = self._spans.get(field)
        return b"" if span is None else self._data[span[0]:span[1]]

    def __repr__(self) -> str:
        state = "" if self.complete else ", incomplete"
        return f"<{self.name}#{self.id:08x} {self.start}:{self.end}{state}>"


def _read_bytes(data: bytes, pos: int) -> Tuple[bytes, int]:
    length = data[pos]
    if length < 254:
        return data[pos + 1:pos + 1 + length], pos + ((length + 4) & ~3)
    length = int.from_bytes(data[pos + 1:pos + 4], "little")
    return data[pos + 4:pos + 4 + length], pos + 4 + ((length + 3) & ~3)


def _value(data: bytes, pos: int, declared: str,
           kind: _Kind) -> Tuple[Any, int]:
    """The value of a declared type at ``pos`` -- walked before, so known to
    be readable -- and the offset after it."""
    operation, argument = kind
    if operation == _FIXED:
        end = pos + argument
        if declared == "int":
            return _INT(data, pos)[0], end
        if declared == "long":
            return _LONG(data, pos)[0], end
        if declared == "double":
            return _DOUBLE(data, pos)[0], end
        if declared == "Bool":
            return _UINT(data, pos)[0] == BOOL_TRUE_CID, end
        return data[pos:end], end
    if operation == _BYTES:
        value, end = _read_bytes(data, pos)
        if declared == "string":
            return bytes(value).decode("utf-8", "replace"), end
        return bytes(value), end
    if operation == _OBJECT:
        cid = _UINT(data, pos)[0]
        value = TLObject(data, _layout(cid), pos)
        return value, value.end
    if operation == _VECTOR:
        pos += 4
    count = _UINT(data, pos)[0]
    pos += 4
    items = []
    item_type = declared[7:-1]
    for _ in range(count):
        item, pos = _value(data, pos, item_type, argument)
        items.append(item)
    return items, pos


def read_object(data: bytes, offset: int = 0) -> Optional[TLObject]:
    """The boxed object at ``offset``; ``None`` when its constructor is not
    in the published schema. Check ``complete`` before relying on ``end``."""
    if offset < 0 or offset + 4 > len(data):
        return None
    layout = _layout(_UINT(data, offset)[0])
    return None if layout is None else TLObject(data, layout, offset)


def _complete(item: TLObject) -> bool:
    return item.complete


_ids_of_type: Dict[str, Tuple[bytes, ...]] = {}


def _markers(type_name: str) -> Tuple[bytes, ...]:
    """The constructor ids of a type as they lie on the wire."""
    markers = _ids_of_type.get(type_name)
    if markers is None:
        markers = _ids_of_type[type_name] = tuple(
            form.id.to_bytes(4, "little")
            for form in published.CONSTRUCTORS.typed(type_name))
    return markers


def find_object(data: bytes, offset: int, type_name: str,
                accept: Accept = _complete) -> Optional[TLObject]:
    """The nearest object of the type ``type_name`` at ``offset`` or after
    it that ``accept`` takes -- by default one that can be read whole."""
    nearest = {}
    for marker in _markers(type_name):
        nearest[marker] = _aligned(data, marker, offset, offset)
    while True:
        marker = min((m for m, at in nearest.items() if at >= 0),
                     key=nearest.__getitem__, default=None)
        if marker is None:
            return None
        item = read_object(data, nearest[marker])
        if item is not None and accept(item):
            return item
        nearest[marker] = _aligned(data, marker, nearest[marker] + 4, offset)


def _aligned(data: bytes, marker: bytes, start: int, origin: int) -> int:
    """The first place of ``marker`` from ``start`` on that is a whole number
    of words from ``origin`` (every TL value is), or -1."""
    at = data.find(marker, start)
    while at >= 0 and (at - origin) & 3:
        at = data.find(marker, at + 1)
    return at


def _find_vector(data: bytes, offset: int, type_name: str) -> Optional[int]:
    """Where the nearest vector of objects of ``type_name`` begins."""
    first = find_object(data, offset + 8, type_name)
    while first is not None:
        head = first.start - 8
        if (_UINT(data, head)[0] == VECTOR_MAGIC
                and 0 < _UINT(data, head + 4)[0] <= len(data) // 4):
            return head
        first = find_object(data, first.start + 4, type_name)
    return None


def read_items(data: bytes, offset: int, type_name: str,
               accept: Optional[Accept] = None) -> List[TLObject]:
    """The objects of the boxed ``Vector<type_name>`` at ``offset``.

    An item that cannot be read whole -- or whose constructor is unknown --
    is passed over: the next one is looked for by its type. An item that
    ``accept`` takes is kept though it is incomplete.
    """
    if offset < 0 or offset + 8 > len(data):
        return []
    if _UINT(data, offset)[0] != VECTOR_MAGIC:
        return []
    items: List[TLObject] = []
    count, pos = _UINT(data, offset + 4)[0], offset + 8
    for _ in range(min(count, len(data) // 4)):
        item = read_object(data, pos)
        if item is not None and (item.complete or (accept and accept(item))):
            items.append(item)
        if item is None or not item.complete:
            item = find_object(data, pos + 4 if item is None else item.end,
                               type_name, accept or _complete)
            if item is None:
                break
            pos = item.start
            continue
        pos = item.end
    return items


__all__ = [
    'TLObject',
    'UnreadableObject',
    'find_object',
    'name_of',
    'read_items',
    'read_object',
]
