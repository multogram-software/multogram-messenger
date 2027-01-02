"""
tgnet.tl.forms
==============

The form a constructor takes on each layer.

``invokeWithLayer`` states the schema a connection speaks, and a client of
that layer writes every request and every object inside it in that layer's
form. Telegram keeps accepting the earlier forms of a request, so a client
sending one is answered normally -- and is seen to be a client other than
the one its ``initConnection`` described: the official applications never
send a request in a form older than the layer they state.

So a constructor the schema moved is not one id but a table of the forms it
took, each from the layer it appeared in::

    MESSAGES_SEND_MESSAGE = LayerForms("messages.sendMessage", {
        218: 0x545CD15A,
        227: 0xFEF48F62,
    })

    MESSAGES_SEND_MESSAGE.at(224)   # 0x545CD15A
    MESSAGES_SEND_MESSAGE.at(232)   # 0xFEF48F62

A table lists the forms of the layers this client speaks (see
:func:`versions.spoken_layers`); the first entry covers every layer up to
the second. Each form is read from the published TL schema of its layer.

Objects and requests that are serialized through a table take the layer as
an argument (:class:`LayerBound`): :meth:`tgnet.auth.AuthConnection.send`
serializes such a request with the layer of the connection it travels on,
and a builder that needs the bytes earlier asks the connection for its
``layer``. There is no default -- a request built without a layer would go
out in a form the connection does not speak.

The forms of a client
---------------------
The rule above has exceptions, and they belong to one application each.
Telegram Android was long behind the schema with a handful of requests: up
to layer 237 (``TLRPC`` of 12.6.4 through 13.4.6) it writes
``messages.getMessages#4222fa74 id:Vector<int>``,
``messages.importChatInvite#6c50051c`` and seven more, and the server
answers them in the stated layer all the same. Its TL classes are generated
from the schema since 13.5.0, so from layer 239 it writes the forms of the
layer like every other client.

A client presented as that application writes what it writes, so a platform
has a table of its own, read the way the main one is::

    MESSAGES_IMPORT_CHAT_INVITE = LayerForms("messages.importChatInvite", {
        177: 0x6C50051C,
        226: 0xDE91436E,
    }, platforms={ANDROID: {
        177: 0x6C50051C,
        239: 0xDE91436E,
    }})

    MESSAGES_IMPORT_CHAT_INVITE.at(232)            # 0xDE91436E
    MESSAGES_IMPORT_CHAT_INVITE.at(232, ANDROID)   # 0x6C50051C
    MESSAGES_IMPORT_CHAT_INVITE.at(239, ANDROID)   # 0xDE91436E

Such a request is :class:`PlatformBound`: the connection serializes it with
its layer and the platform of the client it introduced itself as.
"""

from __future__ import annotations

from bisect import bisect_right
from typing import Dict, FrozenSet, Iterator, Mapping, Optional, Tuple


#: The name of the Telegram Android platform (``tgnet.platforms.ANDROID``).
#: The forms tables key a client's own forms by platform name, and this
#: module sits below the platform registry, which imports the schema.
ANDROID = "android"


class _Table:
    """The forms of one writer: each constructor id from the layer it is
    written at."""

    __slots__ = ("layers", "ids")

    def __init__(self, name: str, forms: Mapping[int, int]):
        if not forms:
            raise ValueError(f"{name}: a constructor needs at least one form")
        ordered = sorted(forms.items())
        self.layers: Tuple[int, ...] = tuple(layer for layer, _cid in ordered)
        self.ids: Tuple[int, ...] = tuple(cid for _layer, cid in ordered)

    def at(self, layer: int) -> int:
        index = bisect_right(self.layers, int(layer)) - 1
        return self.ids[max(index, 0)]

    def __repr__(self) -> str:
        spans = ", ".join(f"{layer}: 0x{cid:08X}"
                          for layer, cid in zip(self.layers, self.ids))
        return f"{{{spans}}}"


class LayerForms:
    """The constructor ids a TL constructor took, by the layer each appeared in.

    Args:
        name: The constructor's TL name, for messages.
        forms: ``{first layer: constructor id}`` of the published schema.
        platforms: The same for a client that is out of step with the
            schema, by platform name (see "The forms of a client" above).
    """

    __slots__ = ("name", "_table", "_platforms")

    def __init__(self, name: str, forms: Mapping[int, int],
                 platforms: Optional[Mapping[str, Mapping[int, int]]] = None):
        self.name = name
        self._table = _Table(name, forms)
        self._platforms: Dict[str, _Table] = {
            platform: _Table(f"{name} on {platform}", own)
            for platform, own in (platforms or {}).items()}

    def at(self, layer: int, platform: Optional[str] = None) -> int:
        """The constructor id of the form ``layer`` speaks -- or, for a
        ``platform`` with a table of its own, the form it writes there.

        A layer older than the first form takes the first: the table starts
        at the oldest layer the client speaks, so it covers every layer a
        connection can state.
        """
        return self._platforms.get(platform, self._table).at(layer)

    def since(self, cid: int) -> int:
        """The layer the form ``cid`` appeared in."""
        return self._table.layers[self._table.ids.index(cid)]

    @property
    def ids(self) -> FrozenSet[int]:
        """Every form's constructor id, the platforms' own included."""
        return frozenset(cid for table in self._tables() for cid in table.ids)

    def _tables(self) -> Iterator[_Table]:
        yield self._table
        yield from self._platforms.values()

    def __contains__(self, cid: object) -> bool:
        return any(cid in table.ids for table in self._tables())

    def __repr__(self) -> str:
        own = "".join(f", {platform}={table!r}"
                      for platform, table in self._platforms.items())
        return f"LayerForms({self.name!r}, {self._table!r}{own})"


class LayerBound:
    """A request or object whose wire form depends on the layer.

    Subclasses implement ``serialize(layer)``. The connection a request is
    sent on supplies its layer (see :meth:`tgnet.auth.AuthConnection.send`);
    a caller that needs the bytes itself -- to nest an object in a request,
    or to wrap a request in another -- passes ``conn.layer``.
    """

    def serialize(self, layer: int) -> bytes:   # pragma: no cover - interface
        raise NotImplementedError


class PlatformBound(LayerBound):
    """A request whose wire form depends on the layer and on the client that
    writes it (see "The forms of a client" above).

    Subclasses implement ``serialize(layer, platform)``.
    :meth:`tgnet.auth.AuthConnection.send` supplies both from the
    connection; a caller that needs the bytes itself passes ``conn.layer``
    and ``conn.platform``.
    """

    def serialize(self, layer: int,                      # pragma: no cover
                  platform: str) -> bytes:              # - interface
        raise NotImplementedError


def wire_bytes(request, layer: int, platform: str) -> bytes:
    """The bytes of ``request`` as a client of ``platform`` speaking
    ``layer`` writes them -- for a sequence that is serialized ahead of the
    connection that sends it."""
    if isinstance(request, (bytes, bytearray)):
        return bytes(request)
    if isinstance(request, PlatformBound):
        return request.serialize(layer, platform)
    if isinstance(request, LayerBound):
        return request.serialize(layer)
    return request.serialize()


__all__ = [
    'ANDROID',
    'LayerForms',
    'LayerBound',
    'PlatformBound',
    'wire_bytes',
]
