"""
Peer resolution — resolves target identifiers to InputPeer bytes.

Supported target formats:
  - ``"@username"`` or ``"username"``
  - ``"https://t.me/username"`` or ``"https://t.me/username/123"``
  - ``"https://t.me/c/1234567890/123"``  (private channel link)
  - ``"https://t.me/username/123?comment=456"`` (a comment under a post, the
    link Telegram itself gives one; ``t.me/c/...`` too) — resolved to the
    chat the comment is a message of, the post's discussion group
  - ``1234567890`` or ``"1234567890"``  (numeric Telegram ID)
  - ``"account"``  (phone number — explicit + prefix, always phone)
  - ``"+1 000 000 0000"`` or ``"+1 (000) 000-0000"``  (phone with visual
    separators — spaces, dashes, dots and parentheses are tolerated)
  - ``"10000000000"``  (auto-detected as phone via E.164 country code validation)

Usage::

    from actions.peer import PeerResolver

    resolver = PeerResolver(conn)
    peer = resolver.resolve("@username")
    conn.send(SomeRequest(peer_bytes=peer.to_input_peer()).serialize())
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass, replace
from typing import Any, Dict, Optional

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.primitives import TL
from multogram_messenger.telegram.tgnet.tl.functions.contacts import (
    ResolvePhone, ResolveUsername,
)
from multogram_messenger.telegram.tgnet.tl.entity_parser import (
    describe_basic_chat, describe_channel, read_entities,
)
from multogram_messenger.telegram.tgnet.tl.layouts import name_of, read_object
from multogram_messenger.telegram.tgnet.tl.message_parser import (
    message_objects,
)
from multogram_messenger.telegram.tgnet.tl.parsers import parse_resolved_peer

log = logging.getLogger(__name__)

from multogram_messenger.telegram.actions.target_classifier import (
    classify_numeric_target,
)


@dataclass
class ResolvedPeer:
    """Resolved Telegram entity with all data needed to build InputPeer."""

    peer_type: str          # "user", "chat", "channel"
    id: int                 # Telegram entity ID
    access_hash: int = 0    # access_hash (0 for basic chats)
    msg_id: int = 0         # optional message ID parsed from link
    name: str = ""          # display name ("first last" / chat title)
    username: str = ""      # public @username, when the peer has one

    def to_dict(self) -> Dict[str, Any]:
        """Serialize to a minimal recipient descriptor.

        Always carries ``type`` and ``id``; the optional ``name`` and
        ``username`` keys are added only when resolution recovered them,
        so a caller can rely on their presence meaning "known" rather
        than having to distinguish an empty string from a real value.
        """
        info: Dict[str, Any] = {"type": self.peer_type, "id": self.id}
        if self.name:
            info["name"] = self.name
        if self.username:
            info["username"] = self.username
        return info

    def to_input_peer(self) -> bytes:
        """Serialize to ``InputPeer`` TL bytes.

        ``parse_target`` returns ``ResolvedPeer(peer_type='user', id=0,
        access_hash=0)`` for the special ``"me"``/``"self"`` target. We
        need to emit ``inputPeerSelf`` for that case — ``inputPeerUser
        (0, 0)`` would be rejected by the server with ``PEER_ID_INVALID``
        because no real user has id=0.
        """
        if self.peer_type == "user":
            if self.id == 0 and self.access_hash == 0:
                return TL.int32(schema.INPUT_PEER_SELF)
            return (TL.int32(schema.INPUT_PEER_USER)
                    + TL.int64(self.id)
                    + TL.int64(self.access_hash))
        if self.peer_type == "chat":
            return TL.int32(schema.INPUT_PEER_CHAT) + TL.int64(self.id)
        if self.peer_type == "channel":
            return (TL.int32(schema.INPUT_PEER_CHANNEL)
                    + TL.int64(self.id)
                    + TL.int64(self.access_hash))
        raise ValueError(f"Unknown peer type: {self.peer_type}")

    def to_input_channel(self) -> bytes:
        """Serialize to ``InputChannel`` TL bytes (channels only)."""
        if self.peer_type != "channel":
            raise ValueError(f"Not a channel: {self.peer_type}")
        return (TL.int32(schema.INPUT_CHANNEL)
                + TL.int64(self.id)
                + TL.int64(self.access_hash))

    def to_input_user(self) -> bytes:
        """Serialize to ``InputUser`` TL bytes (users only).

        Emits ``inputUserSelf`` for the special ``"me"``/``"self"``
        target (``id == 0 and access_hash == 0``) — mirrors the
        ``inputPeerSelf`` shortcut in :meth:`to_input_peer` so a
        user-targeted call (add/remove contact, promote, invite) works
        for the current account too.
        """
        if self.peer_type != "user":
            raise ValueError(f"Not a user: {self.peer_type}")
        if self.id == 0 and self.access_hash == 0:
            return TL.int32(schema.INPUT_USER_SELF)
        return (TL.int32(schema.INPUT_USER)
                + TL.int64(self.id)
                + TL.int64(self.access_hash))


# ===================================================================
# Target string parser
# ===================================================================

# t.me link patterns
_TG_LINK = re.compile(
    r"(?:https?://)?(?:t\.me|telegram\.me)/(.+)", re.IGNORECASE
)
_PRIVATE_CHANNEL = re.compile(r"c/(-?\d+)(?:/(\d+))?")
# Story link: t.me/<username>/s/<story_id> — the "/s/" segment is
# Telegram's wire signal that the trailing number is a story id rather
# than a message id. Checked before _PUBLIC_LINK, which would otherwise
# match only the username and silently drop the story id.
_STORY_LINK = re.compile(r"([a-zA-Z][\w]{3,31})/s/(\d+)")
_PUBLIC_LINK = re.compile(r"([a-zA-Z][\w]{3,31})(?:/(\d+))?")
# The comment a post link points at: t.me/<channel>/<post>?comment=<id>.
_COMMENT_QUERY = re.compile(r"[?&]comment=(\d+)")
# A message of a chat written without a link: "<chat>:<message id>" --
# @username:15, 1234567890:15, -1001234567890:15. No username, id or phone
# holds a colon, so the last one always separates the message.
_MESSAGE_SUFFIX = re.compile(r"^(.+):(\d+)$")
# The Bot API writes a channel's id as -(10**12 + id): -1001234567890.
_CHANNEL_ID_SHIFT = 1_000_000_000_000

# Visual separators commonly used when writing phone numbers: any
# whitespace (``\s`` also covers the Unicode no-break and narrow
# no-break spaces that frontends sometimes inject), dashes, dots and
# parentheses. Stripped before digit validation so a formatted number
# such as "+1 000 000 0000" or "+1 (000) 000-0000" is recognised as a
# phone instead of being rejected. A Telegram ID never carries
# separators, so removing them can only expose a phone, never corrupt
# an ID.
_PHONE_SEPARATORS = re.compile(r"[\s\-.()]")


def _clean_phone(value: str) -> str:
    """Remove visual separators from a phone-like string.

    Leaves a leading ``+`` (if present) and the digits intact so the
    result can be validated with ``str.isdigit`` after stripping the
    sign.
    """
    return _PHONE_SEPARATORS.sub("", value)


def _with_comment(parsed: Dict[str, Any], path: str) -> Dict[str, Any]:
    """``parsed`` with the comment a post link names (``?comment=<id>``).

    Only a link to a post can name one of its comments; on a link without a
    post the query is ignored, as the rest of a link's query always was.
    """
    comment = _COMMENT_QUERY.search(path)
    if comment and parsed.get("msg_id"):
        parsed["comment"] = int(comment.group(1))
    return parsed


# ===================================================================
# E.164 phone number detection
# ===================================================================

def parse_target(target, known_id=None) -> Dict[str, Any]:
    """Parse a target string into a structured descriptor.

    Returns a dict with keys:
      - ``kind``: ``"username"`` | ``"id"`` | ``"channel_id"`` | ``"phone"`` |
                  ``"invite"`` | ``"self"``
      - ``value``: the parsed value (str or int)
      - ``msg_id``: optional message ID from a link or from a
        ``<chat>:<message id>`` target (int or 0)
      - ``comment``: only for a comment link (``<post link>?comment=<id>``):
        the comment's id; ``msg_id`` is then the post it answers

    ``channel_id`` is emitted specifically for ``t.me/c/<id>`` links —
    these links unambiguously point at a private channel / supergroup
    by its raw id, so the resolver can use a channel-aware lookup
    path instead of the bare-id heuristic that defaults to user.
    """
    if isinstance(target, int):
        return {"kind": "id", "value": target, "msg_id": 0}

    target = str(target).strip()

    if not target or target.lower() in ("me", "self", "saved"):
        return {"kind": "self", "value": 0, "msg_id": 0}

    # t.me / telegram.me links
    m = _TG_LINK.match(target)
    if m:
        path = m.group(1)

        # Invite link: t.me/+hash or t.me/joinchat/hash
        if path.startswith("+") or path.startswith("joinchat/"):
            invite_hash = path.lstrip("+")
            if invite_hash.startswith("joinchat/"):
                invite_hash = invite_hash[9:]
            return {"kind": "invite", "value": invite_hash, "msg_id": 0}

        # Private channel: t.me/c/1234567890/123
        # Surface as a channel-typed descriptor — the leading "/c/"
        # segment is Telegram's wire signal that this id refers to a
        # channel (or supergroup), not a user. Without that
        # distinction the resolver would fall back to "default to
        # user" for any non-cached id and the call would surface as
        # ``USER_ID_INVALID``.
        pm = _PRIVATE_CHANNEL.match(path)
        if pm:
            cid = int(pm.group(1))
            msg_id = int(pm.group(2)) if pm.group(2) else 0
            return _with_comment(
                {"kind": "channel_id", "value": cid, "msg_id": msg_id}, path)

        # Story link: t.me/username/s/123 — resolve as the username
        # peer and carry the story id in an extra ``story_id`` key. The
        # peer kind stays ``username`` so the resolver path is unchanged;
        # callers that care about stories read ``story_id``, everyone
        # else ignores it.
        sl = _STORY_LINK.match(path)
        if sl:
            return {"kind": "username", "value": sl.group(1),
                    "msg_id": 0, "story_id": int(sl.group(2))}

        # Public link: t.me/username or t.me/username/123
        pl = _PUBLIC_LINK.match(path)
        if pl:
            username = pl.group(1)
            msg_id = int(pl.group(2)) if pl.group(2) else 0
            return _with_comment(
                {"kind": "username", "value": username, "msg_id": msg_id}, path)

    # A message of a chat without a link: "<chat>:<message id>". The chat is
    # read exactly as it would be on its own, the number is the message.
    suffix = None if m else _MESSAGE_SUFFIX.match(target)
    if suffix:
        parsed = parse_target(suffix.group(1), known_id=known_id)
        parsed["msg_id"] = int(suffix.group(2))
        if parsed.get("fallback"):
            parsed["fallback"]["msg_id"] = parsed["msg_id"]
        return parsed

    # @username
    if target.startswith("@"):
        return {"kind": "username", "value": target[1:], "msg_id": 0}

    # Phone number (with + prefix) — always explicit. Strip visual
    # separators first so formatted numbers like "+1 000 000 0000" or
    # "+1 (000) 000-0000" are accepted, not just bare "+10000000000".
    if target.startswith("+"):
        digits = _clean_phone(target[1:])
        if digits.isdigit():
            return {"kind": "phone", "value": "+" + digits, "msg_id": 0}

    # Negative numeric ID (e.g. channel with -100 prefix). Checked
    # before the cleaned-numeric branch below: a leading "-" is a sign,
    # not a phone separator, so a bare "-100..." must stay an ID rather
    # than being stripped down to a positive phone number.
    if target.startswith("-") and target[1:].isdigit():
        return {"kind": "id", "value": int(target), "msg_id": 0}

    # Numeric value, optionally with visual separators. Once cleaned to
    # pure digits it is either a phone or a Telegram ID:
    #   - if the original carried separators it cannot be an ID (IDs are
    #     always bare digits), so it is unambiguously a phone;
    #   - otherwise use E.164 country-code validation to disambiguate.
    cleaned = _clean_phone(target)
    if cleaned.isdigit():
        verdict = classify_numeric_target(target, cleaned, known_id=known_id)
        log.debug("target %r -> %s (%s)", target, verdict.kind,
                  "; ".join(verdict.reasons))
        if verdict.is_phone:
            return {"kind": "phone", "value": "+" + cleaned, "msg_id": 0}
        parsed = {"kind": "id", "value": int(cleaned), "msg_id": 0}
        if verdict.is_ambiguous:
            # Documented contract first — a bare number is an id — with
            # the other reading kept for the resolver to fall back on.
            parsed["fallback"] = {"kind": "phone",
                                  "value": "+" + cleaned, "msg_id": 0}
        return parsed

    # Assume bare username
    if re.match(r"^[a-zA-Z][\w]{3,31}$", target):
        return {"kind": "username", "value": target, "msg_id": 0}

    raise ValueError(
        f"Cannot parse target {target!r}: expected a @username, a t.me "
        f"link, a numeric Telegram ID, or a phone number "
        f"(e.g. +1 000 000 0000)."
    )


# ===================================================================
# The peers an answer names
# ===================================================================

def read_peers(raw: bytes) -> list:
    """Every peer an answer names that a request can be addressed to, as
    :class:`ResolvedPeer` with its name.

    The resolver seeds its cache with them, so a later lookup by a bare
    numeric id costs no round-trip. A user or a channel needs the access
    hash the account was given; one that is ``min`` came without a usable
    one and is left out. A forbidden channel (banned from, or gone private)
    is kept: a request about it is then answered with what is really wrong
    (CHANNEL_PRIVATE), not with PEER_ID_INVALID. A basic group is addressed
    by its id alone.
    """
    entities = read_entities(raw)
    peers = []
    for peer_type, listed in (("channel", entities.channels),
                              ("user", entities.users)):
        peers.extend(_named_peer(peer_type, entity)
                     for entity in listed.values()
                     if entity.get("access_hash") and not entity["min"])
    peers.extend(_named_peer("chat", chat)
                 for chat in entities.chats.values())
    return peers


def _user_display_name(entity: Dict[str, Any]) -> str:
    """``first_name`` and ``last_name`` as one name; empty for an entity that
    has neither (a deleted account)."""
    parts = (entity.get("first_name"), entity.get("last_name"))
    return " ".join(part for part in parts if part).strip()


def _named_peer(peer_type: str, entity: Dict[str, Any]) -> ResolvedPeer:
    """The peer of an entity an answer carries."""
    name = (_user_display_name(entity) if peer_type == "user"
            else entity.get("title") or "")
    return ResolvedPeer(peer_type=peer_type, id=entity["id"],
                        access_hash=entity.get("access_hash") or 0,
                        name=name, username=entity.get("username") or "")


def read_resolved_peer(raw: bytes) -> ResolvedPeer:
    """The peer a ``contacts.resolvedPeer`` names. The answer carries the
    entity itself, so the caller can show who the recipient is without
    another round-trip. Raises ``ValueError`` for any other answer."""
    resolved = parse_resolved_peer(raw)
    if "error" in resolved:
        raise ValueError(resolved["error"])
    entity = resolved.get("entity") or {"id": resolved["id"]}
    return _named_peer(resolved["type"], entity)


# ===================================================================
# Resolver
# ===================================================================

class PeerResolver:
    """Resolves target strings to ``ResolvedPeer`` via the MTProto API.

    Maintains a local cache so repeated lookups don't cause extra RPCs.
    """

    def __init__(self, conn: AuthConnection):
        self.conn = conn
        self._cache: Dict[str, ResolvedPeer] = {}

    def resolve(self, target, msg_id_override: int = 0) -> ResolvedPeer:
        """Resolve any supported target format to a ``ResolvedPeer``.

        Args:
            target: Username, link, ID, or phone.
            msg_id_override: Force a specific message ID (overrides
                             any ID parsed from a link).
        """
        parsed = parse_target(target, known_id=self._knows_id)
        fallback = parsed.pop("fallback", None)
        try:
            return self._resolve_parsed(parsed, msg_id_override)
        except Exception:
            if not fallback:
                raise
            # The digits read as an id name no peer, and they are also a
            # well-formed number — so they were the number all along.
            log.debug("id reading of %r found nothing; trying it as a phone",
                      target)
            return self._resolve_parsed(fallback, msg_id_override)

    def remember_self(self, user: Optional[Dict[str, Any]]) -> None:
        """Keep the account's own peer, given its User record.

        Its id is how a client addresses Saved Messages, and an account that
        has never saved anything has no such dialog: the id would be looked
        for through the whole dialog list and not be found.
        """
        try:
            own_id = int(user["id"])
            access_hash = int(user["access_hash"])
        except (KeyError, TypeError, ValueError):
            return
        self._cache[f"id:{own_id}"] = ResolvedPeer(
            peer_type="user", id=own_id, access_hash=access_hash,
            name=_user_display_name(user), username=user.get("username") or "")

    def _knows_id(self, entity_id: int) -> bool:
        """Whether this session has already resolved ``entity_id`` to a peer.

        Cache-only on purpose: the point of the signal is to be free. A
        miss means "not known yet", not "does not exist", which is why it
        leaves the digits ambiguous rather than ruling the id out.
        """
        return f"id:{entity_id}" in self._cache

    def resolve_indicator(self, kind: str, value,
                          msg_id_override: int = 0) -> ResolvedPeer:
        """Resolve a peer using an explicit indicator (no auto-detection).

        Use this when the caller already knows what kind of identifier
        it has — skips the heuristic logic in :func:`parse_target` and
        goes straight to the matching resolver call. Reuses the same
        cache as :meth:`resolve`, so a peer resolved by ``id`` here is
        also reachable via ``resolve("@username")`` later.

        Supported kinds:

          - ``"id"``       — numeric Telegram entity id (int or str of digits)
          - ``"phone"``    — E.164 phone number, with or without leading ``+``
          - ``"username"`` — public username (``@`` is stripped)
          - ``"name"``     — display name; resolved via ``contacts.search``
                             and the first exact match (case-insensitive
                             title / full-name) is returned
          - ``"url"``      — ``t.me`` link, invite link, or private channel link
          - ``"self"``     — current account (alias: ``"me"``)

        Raises ``ValueError`` for unknown kinds or unresolved values.
        """
        if not kind:
            raise ValueError("Indicator kind cannot be empty")
        kind = kind.strip().lower()
        parsed = self._normalize_indicator(kind, value)
        return self._resolve_parsed(parsed, msg_id_override)

    @staticmethod
    def _normalize_indicator(kind: str, value) -> Dict[str, Any]:
        """Validate and normalize an explicit indicator descriptor.

        Returns the same dict shape produced by :func:`parse_target`
        so the downstream resolver path can treat both inputs uniformly.
        """
        if kind in ("self", "me"):
            return {"kind": "self", "value": 0, "msg_id": 0}

        if value is None or (isinstance(value, str) and not value.strip()):
            raise ValueError(f"Indicator value for kind {kind!r} is empty")

        if kind == "id":
            if isinstance(value, int):
                return {"kind": "id", "value": value, "msg_id": 0}
            text = str(value).strip()
            if text.startswith("-") and text[1:].isdigit():
                return {"kind": "id", "value": int(text), "msg_id": 0}
            if text.isdigit():
                return {"kind": "id", "value": int(text), "msg_id": 0}
            raise ValueError(f"Invalid id indicator: {value!r}")

        if kind == "phone":
            # Tolerate visual separators (spaces, dashes, parentheses,
            # dots) so the explicit-indicator path accepts the same
            # formatted numbers as the auto-detection path.
            digits = _clean_phone(str(value)).lstrip("+")
            if not digits or not digits.isdigit():
                raise ValueError(f"Invalid phone indicator: {value!r}")
            return {"kind": "phone", "value": "+" + digits, "msg_id": 0}

        if kind == "username":
            text = str(value).strip().lstrip("@")
            if not re.match(r"^[a-zA-Z][\w]{3,31}$", text):
                raise ValueError(f"Invalid username indicator: {value!r}")
            return {"kind": "username", "value": text, "msg_id": 0}

        if kind == "name":
            text = str(value).strip()
            if not text:
                raise ValueError("Name indicator cannot be empty")
            return {"kind": "name", "value": text, "msg_id": 0}

        if kind == "url":
            # Reuse the link parser so we get free invite/private-channel
            # / username / message-id handling. ``parse_target`` raises
            # for non-link inputs, which is the desired behaviour here.
            text = str(value).strip()
            parsed = parse_target(text)
            if parsed["kind"] not in (
                "username", "id", "channel_id", "invite",
            ):
                raise ValueError(f"URL indicator did not yield a peer: {value!r}")
            return parsed

        raise ValueError(f"Unsupported indicator kind: {kind!r}")

    def _resolve_parsed(self, parsed: Dict[str, Any],
                        msg_id_override: int = 0) -> ResolvedPeer:
        """Resolve a peer from a parsed descriptor dict.

        Shared core of :meth:`resolve` and :meth:`resolve_indicator`.
        """
        if parsed.get("comment"):
            post = dict(parsed)
            comment = post.pop("comment")
            return self._resolve_comment(self._resolve_parsed(post), comment,
                                         msg_id_override)

        kind = parsed["kind"]
        value = parsed["value"]
        msg_id = msg_id_override or parsed["msg_id"]

        if kind == "self":
            return ResolvedPeer(peer_type="user", id=0, access_hash=0,
                                msg_id=msg_id)

        cache_key = f"{kind}:{value}"
        if cache_key in self._cache:
            peer = self._cache[cache_key]
            if msg_id:
                peer = ResolvedPeer(peer.peer_type, peer.id,
                                    peer.access_hash, msg_id,
                                    peer.name, peer.username)
            return peer

        if kind == "username":
            peer = self._resolve_username(value)
        elif kind == "id":
            peer = self._resolve_id(value)
        elif kind == "channel_id":
            peer = self._resolve_channel_id(value)
        elif kind == "phone":
            peer = self._resolve_phone(value)
        elif kind == "invite":
            peer = self._resolve_invite(value)
        elif kind == "name":
            peer = self._resolve_name(value)
        else:
            raise ValueError(f"Unsupported target kind: {kind}")

        # The cache keeps the chat, not the message: the id lookups hand back
        # an object another entry already holds, so this target's message goes
        # on a copy -- written onto the shared one, the next target of the same
        # chat without a message would have carried it.
        self._cache[cache_key] = peer
        return replace(peer, msg_id=msg_id) if msg_id != peer.msg_id else peer

    def _resolve_comment(self, post: ResolvedPeer, comment_id: int,
                         msg_id_override: int = 0) -> ResolvedPeer:
        """The chat a comment is a message of, addressed by its post.

        The comments of a channel post are messages of the channel's
        discussion group, numbered there, not in the channel: addressed by
        the channel, comment 17 is the channel's own message 17, or nothing.
        The group comes with the post's thread (getDiscussionMessage), which
        the account reaches without being a member of it. A reply thread of
        a supergroup has no group of its own, and a post with no thread
        leaves the comment in the chat itself.
        """
        from multogram_messenger.telegram.actions.discussion import (
            resolve_discussion,
        )

        chat = post
        if post.peer_type == "channel" and post.msg_id:
            thread = resolve_discussion(self.conn, post, post.msg_id,
                                        resolver=self)
            if thread:
                chat = thread["peer"]
        return ResolvedPeer(chat.peer_type, chat.id, chat.access_hash,
                            msg_id_override or comment_id,
                            chat.name, chat.username)

    def _resolve_username(self, username: str) -> ResolvedPeer:
        """Resolve a @username via ``contacts.resolveUsername``."""
        req = ResolveUsername(username)
        result = self.conn.send(req.serialize())

        if "error_code" in result:
            code = result["error_code"]
            msg = result["error_message"]
            if "USERNAME_NOT_OCCUPIED" in msg:
                raise ValueError(f"Username @{username} not found")
            raise RuntimeError(f"resolveUsername failed: {code} {msg}")

        try:
            peer = read_resolved_peer(result["raw"])
        except ValueError as exc:
            raise RuntimeError(f"Failed to parse resolvedPeer: {exc}") from None
        if not peer.username:
            peer.username = username
        log.debug("Resolved @%s -> %s id=%d", username, peer.peer_type,
                   peer.id)
        return peer

    def _resolve_id(self, entity_id: int) -> ResolvedPeer:
        """Look up a numeric ID from cache or attempt dialog scan.

        Strategy:
          1. Check local cache.
          2. Scan main-folder dialogs for a matching peer (gets access_hash).
          3. Scan archived-folder dialogs.
          4. Default to user with access_hash=0 — modern Telegram user
             IDs are 64-bit and routinely exceed 2 billion since the
             2021 migration, so a numeric ID by itself does not imply
             channel vs. user. Without an access_hash the call will
             fail anyway, but ``USER_ID_INVALID`` is a more honest
             error than a misleading ``CHANNEL_INVALID``.
        """
        # Check cache for any entry with this ID
        for peer in self._cache.values():
            if peer.id == entity_id:
                return peer

        # -100<id> is how the Bot API and most tools write a channel or a
        # supergroup; the channel itself is <id>, found the way a t.me/c/<id>
        # link finds it. Nothing in the cache carries the -100 form.
        if entity_id < -_CHANNEL_ID_SHIFT:
            return self._resolve_channel_id(-entity_id - _CHANNEL_ID_SHIFT)

        # Other negative IDs (basic groups) always need access_hash
        if entity_id < 0:
            raise ValueError(
                f"Channel/group ID {entity_id} not in cache. Resolve by "
                f"@username first, or provide a t.me link with @username."
            )

        # Try main-folder dialogs first (most common case).
        peer = self._find_in_dialogs(entity_id, folder_id=0)
        if peer:
            self._cache[f"id:{entity_id}"] = peer
            return peer

        # Fall back to archived dialogs — users often archive 1-on-1
        # chats they rarely open, and the bot account that issued the
        # parse_messages call may have done exactly that.
        peer = self._find_in_dialogs(entity_id, folder_id=1)
        if peer:
            self._cache[f"id:{entity_id}"] = peer
            return peer

        # Unknown peer — default to user. The legacy "ID > 2B = channel"
        # heuristic was correct only for pre-2021 32-bit IDs and is
        # actively harmful today (modern user IDs are 5-10 billion and
        # would be misclassified as channels, producing CHANNEL_INVALID).
        log.debug(
            "ID %d not found in main or archived dialogs — "
            "attempting as user with access_hash=0", entity_id
        )
        return ResolvedPeer(peer_type="user", id=entity_id, access_hash=0)

    def _resolve_channel_id(self, channel_id: int) -> ResolvedPeer:
        """Resolve a channel by its raw id.

        Triggered by ``t.me/c/<id>`` links — those unambiguously
        identify a channel, so the lookup must NOT fall back to the
        user path (which would surface as ``USER_ID_INVALID``).
        Strategy:

          1. Reuse any existing channel entry in the local cache.
          2. Walk main + archive dialogs for a channel with the same
             id. If the account is a member we recover its
             ``access_hash`` without an extra RPC.
          3. Raise a structured :class:`ValueError` carrying a
             ``CHANNEL_NOT_ACCESSIBLE`` code when the account has no
             relationship with the channel — the caller surfaces this
             as a proper error envelope instead of a misleading
             ``USER_ID_INVALID``.
        """
        # Cache hit?
        for peer in self._cache.values():
            if peer.id == channel_id and peer.peer_type == "channel":
                return peer

        # Try the foreground dialogs first, then the archive folder.
        for folder_id in (0, 1):
            peer = self._find_in_dialogs(channel_id, folder_id=folder_id)
            if peer and peer.peer_type == "channel":
                self._cache[f"id:{channel_id}"] = peer
                return peer

        # The account has no observable relationship with this
        # channel — without an ``access_hash`` the MTProto layer
        # rejects every channel-targeted call. Surfacing this as a
        # ``ValueError`` with a stable code lets the handler return
        # a clean structured response instead of a wire-level error.
        err = ValueError(
            f"Private channel {channel_id} is not accessible — the "
            "account is not a member and no invite link / "
            "access_hash is available. Join the channel or supply "
            "an invite link (t.me/+<hash>) to inspect it."
        )
        err.error_code = "CHANNEL_NOT_ACCESSIBLE"
        err.channel_id = channel_id
        raise err

    # Hard cap on pagination depth in ``_find_in_dialogs``. With the
    # default page size of 100 dialogs, ``MAX_DIALOG_PAGES = 30`` lets
    # the scan reach 3000 peers — covers the long tail of accounts
    # subscribed to many channels while keeping the worst-case scan
    # bounded at ~30 RPCs. Past the cap the method gives up and
    # returns ``None`` so the caller can fall through to the
    # ``USER_ID_INVALID`` / stub path.
    MAX_DIALOG_PAGES = 30

    def _find_in_dialogs(self, entity_id: int,
                         folder_id: int = 0) -> ResolvedPeer | None:
        """Scan dialogs in the given folder for a peer by ID.

        ``folder_id`` 0 = main, 1 = archive. Returns ``None`` if the
        peer is not in this folder; the caller may try other folders.

        On a successful page fetch this method also seeds the
        resolver cache with every peer it parses, so subsequent
        ``resolve(<id>)`` calls hit the cache instead of paying for
        another ``messages.getDialogs`` round-trip.

        Paginates up to ``MAX_DIALOG_PAGES`` pages (≈ 3000 dialogs)
        when the target isn't on the first page — important for
        accounts subscribed to many channels where the requested peer
        may be paginated past the first batch.
        """
        from multogram_messenger.telegram.tgnet.tl.functions.messages import (
            GetDialogs,
        )
        from multogram_messenger.telegram.actions.get_dialogs import (
            _build_offset_peer_bytes, read_dialogs,
        )

        offset_date = 0
        offset_id = 0
        offset_peer: Optional[Dict[str, Any]] = None
        prev_offset_id = -1
        prev_offset_date = -1

        for page in range(self.MAX_DIALOG_PAGES):
            try:
                op_bytes = (_build_offset_peer_bytes(offset_peer)
                            if offset_peer else None)
                req = GetDialogs(
                    limit=100, exclude_pinned=False,
                    folder_id=folder_id if folder_id else None,
                    offset_date=offset_date,
                    offset_id=offset_id,
                    offset_peer_bytes=op_bytes,
                )
                result = self.conn.send(req.serialize())
                if "raw" not in result:
                    return None
                raw = result["raw"]
            except Exception as e:
                log.debug(
                    "Dialog scan for ID %d (page %d) failed: %s",
                    entity_id, page + 1, e,
                )
                return None

            peers = read_peers(raw)
            # Seed every peer we found, not just the requested id —
            # subsequent ``resolve`` calls hit the cache for free.
            for peer in peers:
                self._cache.setdefault(f"id:{peer.id}", peer)

            for peer in peers:
                if peer.id == entity_id:
                    return peer

            # Walk the dialog list to derive the next-page cursor
            # (top_message_id + date of the last dialog plus its
            # peer descriptor).
            dialogs = read_dialogs(raw)
            if not dialogs:
                return None

            last_dialog = dialogs[-1]
            new_offset_id = int(last_dialog.get("top_message") or 0)
            new_offset_date = self._lookup_message_date(
                raw, new_offset_id,
            ) or offset_date

            # End-of-list detection: pagination is exhausted when the
            # cursor stops advancing. Comparing to ``len(peers)`` is
            # wrong — every full page returns 100 peers regardless of
            # which 100 they are, so two consecutive full pages would
            # falsely trip a "no progress" check and abort the scan.
            # Instead, compare the cursor pair: if ``offset_id`` and
            # ``offset_date`` are unchanged from the previous page,
            # the server is replaying the same window and we are done.
            if (new_offset_id == prev_offset_id
                    and new_offset_date == prev_offset_date):
                return None
            prev_offset_id = new_offset_id
            prev_offset_date = new_offset_date

            offset_id = new_offset_id
            offset_date = new_offset_date
            offset_peer = {
                "peer_type": last_dialog.get("peer_type"),
                "peer_id": str(last_dialog.get("peer_id") or 0),
            }
            cached_peer = self._cache.get(
                f'id:{last_dialog.get("peer_id")}'
            )
            if cached_peer and cached_peer.access_hash:
                offset_peer["access_hash"] = str(cached_peer.access_hash)

            if not offset_id:
                return None

        log.debug(
            "ID %d not found after scanning %d dialog pages in folder %d",
            entity_id, self.MAX_DIALOG_PAGES, folder_id,
        )
        return None

    @staticmethod
    def _lookup_message_date(raw: bytes, msg_id: int) -> int:
        """The ``date`` of the message ``msg_id`` of a dialogs answer.

        Used by :meth:`_find_in_dialogs` to advance the pagination
        cursor. Returns ``0`` when the answer does not carry the message
        -- the caller keeps the previous date as a fallback (the server
        tolerates stale date offsets within a small window).
        """
        if not msg_id:
            return 0
        for message in message_objects(raw):
            if message.get("id") == msg_id:
                return message.get("date", 0)
        return 0

    # ------------------------------------------------------------------
    # Cache seeding
    # ------------------------------------------------------------------

    def remember(self, raw: bytes) -> int:
        """Cache every peer an answer names; returns how many were added.

        Any answer or update will do (see :func:`read_peers` for which of
        its entities can be addressed). Subsequent calls with a bare numeric
        id then find the access hash without another round-trip. Existing
        cache entries are kept — a fresh page must not overwrite a
        username-resolved peer.
        """
        added = 0
        for peer in read_peers(raw):
            key = f"id:{peer.id}"
            if key not in self._cache:
                self._cache[key] = peer
                added += 1
        return added

    def _resolve_phone(self, phone: str) -> ResolvedPeer:
        """Resolve a phone number via ``contacts.resolvePhone``.

        A lookup that adds nothing to the account. The phone used to be
        imported as a contact to reach the user, and the contact was never
        removed: every phone-addressed target stayed in the account's
        contacts as "x" -- a trace no person leaves. Both calls answer under
        the same privacy (who may find the user by number), so the import
        reached nobody the lookup does not.
        """
        # Ensure phone has + prefix for the API
        if not phone.startswith("+"):
            phone = "+" + phone

        result = self.conn.send(ResolvePhone(phone).serialize())

        if "error_code" in result:
            code = result["error_code"]
            msg = result["error_message"]
            if "PHONE_NOT_OCCUPIED" in msg or "PHONE_NUMBER_INVALID" in msg:
                raise ValueError(
                    f"Phone {phone} is not registered on Telegram "
                    f"or the user does not let others find them by number.")
            raise RuntimeError(f"contacts.resolvePhone failed: {code} {msg}")

        raw = result.get("raw", b"")
        try:
            peer = read_resolved_peer(raw)
        except ValueError as exc:
            raise ValueError(
                f"Phone {phone} could not be resolved: {exc}") from None
        if peer.peer_type != "user":
            raise ValueError(
                f"Phone {phone} could not be resolved: {peer.peer_type}")
        log.debug("Resolved phone %s -> user id=%d", phone, peer.id)
        # Also cache by phone for future lookups
        self._cache[f"phone:{phone}"] = peer
        self._cache[f"id:{peer.id}"] = peer
        return peer

    def _resolve_invite(self, invite_hash: str) -> ResolvedPeer:
        """Resolve an invite link hash via ``messages.checkChatInvite``.

        Extracts the channel/chat info from the invite without joining.
        If the account has already joined, the response includes the
        full chat object with access_hash.
        """
        req = (TL.int32(schema.MESSAGES_CHECK_CHAT_INVITE)
               + TL.string(invite_hash))
        result = self.conn.send(req)

        if "error_code" in result:
            code = result["error_code"]
            msg = result["error_message"]
            if "INVITE_HASH_EXPIRED" in msg:
                raise ValueError("Invite link has expired")
            if "INVITE_HASH_INVALID" in msg:
                raise ValueError("Invalid invite link")
            raise RuntimeError(f"checkChatInvite failed: {code} {msg}")

        raw = result.get("raw", b"")
        if not raw or len(raw) < 8:
            raise ValueError("Empty checkChatInvite response")

        invite = read_object(raw)
        if invite is not None and invite.name == "chatInvite":
            raise ValueError(
                "Not a member of this chat. Use join_target "
                "with the invite link first, then retry the action.")

        # chatInviteAlready, chatInvitePeek: the chat itself.
        chat = invite.get("chat") if invite is not None else None
        channel, group = describe_channel(chat), describe_basic_chat(chat)
        if channel is None and group is None:
            cid = int.from_bytes(raw[:4], "little", signed=False)
            raise ValueError("Unexpected checkChatInvite response: "
                             + (name_of(cid) or f"0x{cid:08X}"))

        peer = _named_peer("channel" if channel else "chat", channel or group)
        if channel and not peer.access_hash:
            # The answer may leave the access_hash out: join_target cached
            # it when it joined.
            cached = self._cache.get(f"id:{peer.id}")
            if cached and cached.access_hash:
                peer.access_hash = cached.access_hash
            else:
                raise ValueError(
                    f"Channel {peer.id} has no access_hash available. "
                    f"Leave and rejoin using join_target with "
                    f"the invite link to cache the access credentials.")

        log.debug("Resolved invite %s -> %s id=%d",
                  invite_hash[:8], peer.peer_type, peer.id)
        self._cache[f"invite:{invite_hash}"] = peer
        self._cache[f"id:{peer.id}"] = peer
        return peer

    def _resolve_name(self, name: str) -> ResolvedPeer:
        """Resolve a peer by display name via ``contacts.search``.

        Telegram's global search ranks results by relevance and proximity
        — pick the first result whose display name matches the query
        case-insensitively. Falls back to the top result if nothing
        matches exactly, since users often type partial / fuzzy names.

        Caches every entity returned in the same response so subsequent
        lookups (by id or username) hit the cache.
        """
        from multogram_messenger.telegram.actions.search_entities import (
            search_entities,
        )

        results = search_entities(self.conn, name, limit=20,
                                  resolver=self,
                                  include_messages=False)
        if not results.get("success"):
            raise ValueError(f"Name search failed: {results.get('error')}")

        target_lower = name.strip().lstrip("@").lower()

        def display_name(entry: Dict[str, Any]) -> str:
            if entry.get("type") == "channel" or entry.get("title"):
                return (entry.get("title") or "").lower()
            first = (entry.get("first_name") or "").strip()
            last = (entry.get("last_name") or "").strip()
            uname = (entry.get("username") or "").strip()
            full = f"{first} {last}".strip()
            return (full or uname).lower()

        candidates: list = []
        candidates.extend(results.get("channels") or [])
        candidates.extend(results.get("chats") or [])
        candidates.extend(results.get("users") or [])

        # Exact match first
        for entry in candidates:
            if display_name(entry) == target_lower:
                return self._peer_from_search_entry(entry)
        # Username match (allows @username -> "Full Name")
        for entry in candidates:
            uname = (entry.get("username") or "").lower()
            if uname and uname == target_lower:
                return self._peer_from_search_entry(entry)
        # Fall back to first result with an access_hash
        for entry in candidates:
            if entry.get("access_hash") is not None and entry.get("id"):
                return self._peer_from_search_entry(entry)

        raise ValueError(f"No entity found for name {name!r}")

    @staticmethod
    def _peer_from_search_entry(entry: Dict[str, Any]) -> ResolvedPeer:
        etype = entry.get("type")
        if etype == "channel":
            peer_type = "channel"
        elif etype == "chat":
            peer_type = "chat"
        else:
            peer_type = "user"
        name = (entry.get("title")
                if peer_type in ("channel", "chat")
                else _user_display_name(entry))
        return ResolvedPeer(
            peer_type=peer_type,
            id=int(entry["id"]),
            access_hash=int(entry.get("access_hash") or 0),
            name=name or "",
            username=entry.get("username") or "",
        )

    def cached_peer_type(self, target) -> Optional[str]:
        """Return the peer_type of ``target`` from the cache, without any RPC.

        Used by the error-guidance layer to decide whether a failed message
        send was aimed at a channel (comment) or a user/group (reply) without
        paying for a network round-trip on the failure path. Returns ``None``
        when the target cannot be parsed or has not been resolved yet.
        """
        try:
            parsed = parse_target(target)
        except (ValueError, TypeError):
            return None
        cached = self._cache.get(f"{parsed['kind']}:{parsed['value']}")
        if cached:
            return cached.peer_type
        value = parsed.get("value")
        if isinstance(value, int):
            for peer in self._cache.values():
                if peer.id == value:
                    return peer.peer_type
        return None

    def put(self, peer: ResolvedPeer) -> None:
        """Manually cache a resolved peer (e.g., from a prior session)."""
        self._cache[f"id:{peer.id}"] = peer
