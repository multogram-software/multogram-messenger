"""contacts namespace."""

from __future__ import annotations

from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.forms import LayerBound
from multogram_messenger.telegram.tgnet.tl.primitives import TL


class ResolveUsername:
    """contacts.resolveUsername#725afbbc flags:# username:string
    referer:flags.0?string = contacts.ResolvedPeer

    ``referer`` (the start parameter of a referral link) is left out, as a
    client resolving a typed username does.
    """
    CONSTRUCTOR = schema.CONTACTS_RESOLVE_USERNAME

    def __init__(self, username: str):
        self.username = username.lstrip("@")

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int32(0)
                + TL.string(self.username))


class ResolvePhone:
    """contacts.resolvePhone#8af94344 phone:string = contacts.ResolvedPeer

    Finds the user a phone number belongs to without adding a contact --
    the lookup a client makes for a ``t.me/+<number>`` link. The user's
    privacy of being found by number applies, as it does to an import.
    """
    CONSTRUCTOR = schema.CONTACTS_RESOLVE_PHONE

    def __init__(self, phone: str):
        self.phone = phone

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + TL.string(self.phone)


class AddContact:
    """contacts.addContact#d9ba2e54 flags:#
    add_phone_privacy_exception:flags.0?true
    id:InputUser first_name:string last_name:string
    phone:string note:flags.1?TextWithEntities = Updates"""
    CONSTRUCTOR = schema.CONTACTS_ADD_CONTACT

    def __init__(self, input_user_bytes: bytes, first_name: str,
                 last_name: str = "", phone: str = "",
                 add_phone_privacy_exception: bool = False):
        self.input_user_bytes = input_user_bytes
        self.first_name = first_name
        self.last_name = last_name
        self.phone = phone
        self.add_phone_privacy_exception = add_phone_privacy_exception

    def serialize(self) -> bytes:
        flags = 1 if self.add_phone_privacy_exception else 0
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int32(flags)
                + self.input_user_bytes
                + TL.string(self.first_name)
                + TL.string(self.last_name)
                + TL.string(self.phone))


class Block(LayerBound):
    """contacts.block flags:# my_stories_from:flags.0?true ... id:InputPeer
    = Bool (see :data:`schema.CONTACTS_BLOCK`) -- until it is unblocked."""
    FORMS = schema.CONTACTS_BLOCK

    def __init__(self, peer_bytes: bytes):
        self.peer_bytes = peer_bytes

    def serialize(self, layer: int) -> bytes:
        return (TL.int32(self.FORMS.at(layer))
                + TL.int32(0)
                + self.peer_bytes)


class Unblock:
    """contacts.unblock#b550d328 flags:# my_stories_from:flags.0?true
    id:InputPeer = Bool"""
    CONSTRUCTOR = schema.CONTACTS_UNBLOCK

    def __init__(self, peer_bytes: bytes):
        self.peer_bytes = peer_bytes

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int32(0)
                + self.peer_bytes)


class Search(LayerBound):
    """contacts.search q:string limit:int = contacts.Found

    Substring search for users / chats / channels — the same RPC the
    Telegram Android client uses for the global search field. From layer
    226 the form starts with a flags word (``broadcasts`` / ``bots``,
    left unset: the unfiltered search).
    """
    FORMS = schema.CONTACTS_SEARCH

    def __init__(self, query: str, limit: int = 20):
        self.query = query
        self.limit = int(limit)

    def serialize(self, layer: int) -> bytes:
        constructor = self.FORMS.at(layer)
        head = TL.int32(constructor)
        if constructor == schema.CONTACTS_SEARCH_L226:
            head += TL.int32(0)
        return head + TL.string(self.query) + TL.int32(self.limit)


class GetTopPeers:
    """contacts.getTopPeers#973478b6 flags:#
        correspondents:flags.0?true
        bots_pm:flags.1?true
        bots_inline:flags.2?true
        phone_calls:flags.3?true
        forward_users:flags.4?true
        forward_chats:flags.5?true
        groups:flags.10?true
        channels:flags.15?true
        bots_app:flags.16?true
        offset:int limit:int hash:long = contacts.TopPeers

    The "frequently contacted" list the official Telegram client shows
    above the search bar — ordered by rating (how often / recently the
    account interacted with each peer). Each ``flag`` selects one
    category; flags can be combined and the response returns the
    matching categories in the same vector.

    Use ``hash=0`` to always fetch a fresh copy. Pass the hash that
    the client computes from its locally cached list to let the
    server respond with ``contacts.topPeersNotModified`` (an empty
    body that means "your cache is still up to date").
    """
    CONSTRUCTOR = schema.CONTACTS_GET_TOP_PEERS

    # Category-name → flag-bit map. Public so callers can build the
    # request from a plain list of strings.
    CATEGORY_FLAGS = {
        'correspondents':  1 << 0,
        'bots_pm':         1 << 1,
        'bots_inline':     1 << 2,
        'phone_calls':     1 << 3,
        'forward_users':   1 << 4,
        'forward_chats':   1 << 5,
        'groups':          1 << 10,
        'channels':        1 << 15,
        'bots_app':        1 << 16,
    }

    def __init__(self, categories=None,
                 offset: int = 0, limit: int = 100,
                 hash_val: int = 0):
        """Build a request.

        ``categories`` may be:
          * ``None`` — defaults to ``['correspondents']``, matching
            what the official client requests when the suggestions
            row first opens.
          * a list of strings drawn from :attr:`CATEGORY_FLAGS`.
          * an int — a pre-computed flags word for callers that
            already speak the bitmap.
        """
        if categories is None:
            self.flags = self.CATEGORY_FLAGS['correspondents']
        elif isinstance(categories, int):
            self.flags = categories
        else:
            self.flags = 0
            for name in categories:
                bit = self.CATEGORY_FLAGS.get(name)
                if bit is None:
                    raise ValueError(f"Unknown top-peer category: {name!r}")
                self.flags |= bit
        self.offset = int(offset)
        self.limit = int(limit)
        self.hash_val = int(hash_val or 0)

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int32(self.flags)
                + TL.int32(self.offset)
                + TL.int32(self.limit)
                + TL.int64(self.hash_val))
