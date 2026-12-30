"""
Edit the authenticated user's profile.

Supports: first_name, last_name, about, username, photo (avatar), and the
personal channel shown on the profile page.
Each field is updated independently — failures in one field don't
block others. Returns per-field success status.

An empty value clears what can be cleared: ``about=""`` removes the bio,
``username=""`` gives the handle up, ``personal_channel=""`` takes the
personal channel off the profile, and ``photo=""`` deletes the profile
photos, every one of them, so the profile shows no avatar at all rather than
the previous one -- or, with ``photo_clear="current"``, only the avatar shown
now, so the previous one shows again.

The personal channel is named the way the account's own entities are
numbered (:func:`actions.get_dialogs.get_owned_entities`): its index among
them (1 = the first the account created, -1 = the newest), or the channel's
id, @username or t.me link. It is set the way the official client sets it:
the channels the account may show (``channels.getAdminedPublicChannels``
with ``for_personal``) are read, and the one named must be among them -- a
public broadcast channel -- before ``account.updatePersonalChannel``.

Usage::

    from actions.edit_profile import edit_profile

    result = edit_profile(conn, first_name="John", about="Hello",
                          photo="C:/avatar.jpg", session_path="...")
    cleared = edit_profile(conn, photo="")      # no avatar
"""

from __future__ import annotations

import logging
import re
from typing import Any, Dict, Optional, Tuple

from multogram_messenger import paths
from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.primitives import (
    TL, TLReader, VECTOR_MAGIC, BOOL_FALSE_CID,
)
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.entity_parser import read_entities
from multogram_messenger.telegram.tgnet.tl.functions.account import (
    UpdateProfile, UpdateUsername, UpdatePersonalChannel,
)
from multogram_messenger.telegram.tgnet.tl.functions.channels import (
    GetAdminedPublicChannels,
)
from multogram_messenger.telegram.tgnet.tl.functions.photos import (
    GetUserPhotos, DeletePhotos,
)

from multogram_messenger.telegram.actions.errors import (
    check_rpc_result, ActionError,
)

log = logging.getLogger(__name__)

# How many photos one clear may delete. The profile gallery is small in
# practice; the bound only keeps a server that keeps answering with the same
# photo from turning the loop into a flood.
_MAX_PHOTOS_TO_DELETE = 100


def edit_profile(conn: AuthConnection,
                 first_name: str = None,
                 last_name: str = None,
                 about: str = None,
                 username: str = None,
                 photo: str = None,
                 session_path: str = None,
                 photo_clear: str = "all",
                 personal_channel: Any = None,
                 resolver=None) -> Dict[str, Any]:
    """Update the current account's profile fields.

    Each field is updated independently. Returns per-field results.

    Args:
        conn: Authenticated MTProto connection.
        first_name: New first name (1-64 chars).
        last_name: New last name (0-64 chars).
        about: New bio/about text (0-140 chars).
        username: New username (5-32 chars). Empty to remove.
        photo: Path to image file for profile photo.
        session_path: Session file for photo upload.
        photo_clear: What an empty ``photo`` removes: ``"all"`` (default)
            every profile photo, ``"current"`` only the avatar shown now, so
            the one before it shows again -- how a photo that was set for a
            while is taken back without losing the ones it replaced.
        personal_channel: The channel to show on the profile: an index
            among the account's own entities (1 = first created, -1 =
            newest), or the channel's id, @username or t.me link. Empty
            removes the personal channel; None leaves it as it is.
        resolver: The session's PeerResolver, seeded with what the entity
            lookup reads.
    """
    changes = {}
    has_any = False

    # Update name and about via account.updateProfile
    if first_name is not None or last_name is not None or about is not None:
        has_any = True

        if about is not None:
            changes["about"] = _try_update(
                conn, "about", about,
                lambda: _update_profile(conn, about=about))

        if first_name is not None or last_name is not None:
            name_result = _try_update(
                conn, "name", None,
                lambda: _update_profile(conn, first_name=first_name,
                                        last_name=last_name))
            if first_name is not None:
                changes["first_name"] = {
                    "success": name_result["success"],
                    "value": first_name if name_result["success"] else None,
                }
                if not name_result["success"]:
                    changes["first_name"]["error"] = name_result.get("error")
            if last_name is not None:
                changes["last_name"] = {
                    "success": name_result["success"],
                    "value": last_name if name_result["success"] else None,
                }
                if not name_result["success"]:
                    changes["last_name"]["error"] = name_result.get("error")

    # Update username
    if username is not None:
        has_any = True
        changes["username"] = _try_update(
            conn, "username", username,
            lambda: _update_username(conn, username))

    # Update profile photo — a path sets one, an empty value clears them
    if photo is not None:
        has_any = True
        if str(photo).strip():
            changes["photo"] = _try_update(
                conn, "photo", photo,
                lambda: _upload_profile_photo(conn, photo, session_path))
        else:
            current_only = str(photo_clear or "all").strip().lower() == "current"
            changes["photo"] = _try_delete_profile_photos(
                conn, limit=1 if current_only else _MAX_PHOTOS_TO_DELETE)

    # The personal channel shown on the profile -- named, or taken off.
    if personal_channel is not None:
        has_any = True
        changes["personal_channel"] = _try_set_personal_channel(
            conn, personal_channel, resolver)

    if not has_any:
        return {"success": False,
                "error": "At least one field or the personal channel is required"}

    return {"success": True, "changes": changes}


def _try_update(conn, field: str, value, action_fn) -> Dict[str, Any]:
    """Execute an update action and return per-field result."""
    try:
        action_fn()
        return {"success": True, "value": value}
    except (ActionError, RuntimeError, ValueError) as e:
        log.warning("Failed to update %s: %s", field, e)
        return {"success": False, "value": None, "error": str(e)}


def _try_delete_profile_photos(conn: AuthConnection,
                               limit: int = _MAX_PHOTOS_TO_DELETE) -> Dict[str, Any]:
    """Clear the avatar and report it the way every other field is reported,
    with how many photos went."""
    try:
        removed = _delete_profile_photos(conn, limit=limit)
        return {"success": True, "value": None, "removed": removed}
    except (ActionError, RuntimeError, ValueError) as e:
        log.warning("Failed to delete the profile photos: %s", e)
        return {"success": False, "value": None, "error": str(e)}


# A link to a public channel: its name is the first part of the path.
_CHANNEL_LINK = re.compile(
    r'^(?:https?://)?(?:www\.)?(?:t|telegram)\.me/(?:s/)?([A-Za-z0-9_]+)', re.I)
_WHOLE_NUMBER = re.compile(r'^[+-]?\d+$')


def _try_set_personal_channel(conn: AuthConnection, target: Any,
                              resolver=None) -> Dict[str, Any]:
    """Set or take off the personal channel and report it the way every
    other field is reported."""
    try:
        return _set_personal_channel(conn, target, resolver)
    except (ActionError, RuntimeError, ValueError) as e:
        log.warning("Failed to set the personal channel: %s", e)
        return {"success": False, "value": None, "error": str(e)}


def _set_personal_channel(conn: AuthConnection, target: Any,
                          resolver=None) -> Dict[str, Any]:
    """Show the channel ``target`` names on the profile, or none when it is
    empty. Returns the field result: the channel as ``value`` (id, title,
    username, and its ``index`` among the account's own entities when it
    was named by one), ``removed`` when the channel was taken off.
    """
    text = '' if target is None else str(target).strip()
    if not text:
        _update_personal_channel(conn, None)
        return {"success": True, "value": None, "removed": True}

    # The channels the account may show, as the official client lists them
    # for its picker: what Telegram itself considers eligible.
    candidates = _personal_channel_candidates(conn)
    channel_id, entity = _personal_channel_named(conn, text, candidates, resolver)
    chan = candidates.get(channel_id) if channel_id else None
    if chan is None:
        raise ValueError(_not_eligible(text, entity))

    _update_personal_channel(
        conn,
        TL.int32(schema.INPUT_CHANNEL) + TL.int64(channel_id)
        + TL.int64(int(chan.get("access_hash") or 0)))
    value = {"id": channel_id, "title": chan.get("title"),
             "username": chan.get("username")}
    if entity is not None and entity.get("index"):
        value["index"] = entity["index"]
    return {"success": True, "value": value}


def _personal_channel_named(conn: AuthConnection, text: str,
                            candidates: Dict[int, Dict[str, Any]],
                            resolver=None
                            ) -> Tuple[Optional[int], Optional[Dict[str, Any]]]:
    """``(channel id, own entity)`` the text names. A whole number is an
    index among the account's own entities (1 = first created, -1 = newest),
    else the id of a channel (Bot API ``-100...`` form too). Anything else
    is a @username or a t.me link, matched against ``candidates``. The own
    entity is returned when the account owns what is named, so a refusal
    can say what it is."""
    if _WHOLE_NUMBER.match(text):
        from multogram_messenger.telegram.actions.get_dialogs import (
            get_owned_entities, entity_by_index,
        )
        number = int(text)
        owned = get_owned_entities(conn, resolver=resolver, backfill_missing=False)
        entity = entity_by_index(owned, number)
        if entity is not None:
            return int(entity.get("peer_id") or 0), entity
        channel_id = abs(number)
        if text.startswith('-100') and len(text) > 4:
            channel_id = int(text[4:])
        entity = next((e for e in owned if e.get("peer_type") == "channel"
                       and int(e.get("peer_id") or 0) == channel_id), None)
        if entity is None and channel_id not in candidates:
            raise ValueError(
                f"{text} names none of the account's {len(owned)} own entities "
                f"(index 1..{len(owned)}, or -1 for the newest) and no channel "
                "it may show on its profile")
        return channel_id, entity

    link = _CHANNEL_LINK.match(text)
    name = (link.group(1) if link else text.lstrip('@')).lower()
    for channel_id, chan in candidates.items():
        if str(chan.get("username") or "").lower() == name:
            return channel_id, None
    return None, None


def _personal_channel_candidates(conn: AuthConnection) -> Dict[int, Dict[str, Any]]:
    """The channels the account may show on its profile, by id:
    ``channels.getAdminedPublicChannels`` with ``for_personal``."""
    raw = check_rpc_result(
        conn.send(GetAdminedPublicChannels(for_personal=True).serialize()),
        "channels.getAdminedPublicChannels")
    return {channel_id: chan
            for channel_id, chan in read_entities(raw).channels.items()
            if not chan.get("forbidden")}


def _not_eligible(text: str, entity: Optional[Dict[str, Any]]) -> str:
    """Why the entity a personal channel was named by cannot be one."""
    if entity is None:
        return (f"{text} is not among the channels the account may show on its "
                "profile: a public channel the account owns")
    label = f"entity {entity.get('index')} ({entity.get('name') or entity.get('peer_id')})"
    if entity.get("peer_type") == "chat" or entity.get("megagroup"):
        return f"{label} is a group: only a channel can be shown on the profile"
    if not entity.get("username"):
        return f"{label} is a private channel: only a public channel can be shown on the profile"
    return f"{label} is not among the channels Telegram lets the account show on its profile"


def _update_personal_channel(conn: AuthConnection, channel_bytes: Optional[bytes]):
    """account.updatePersonalChannel -- ``None`` takes the channel off."""
    raw = check_rpc_result(
        conn.send(UpdatePersonalChannel(channel_bytes).serialize()),
        "account.updatePersonalChannel")
    if raw[:4] == TL.int32(BOOL_FALSE_CID):
        raise ValueError("Telegram did not change the personal channel")


def _delete_profile_photos(conn: AuthConnection,
                           limit: int = _MAX_PHOTOS_TO_DELETE) -> int:
    """Delete the account's profile photos, newest first, at most ``limit``
    of them; return how many went. ``limit=1`` removes the current avatar.

    One photo per round: ``photos.getUserPhotos`` asked for the newest photo,
    then ``photos.deletePhotos`` for it. Reading only the head of the answer
    keeps the parsing to the three fields a deletion needs, instead of walking
    every size and video variant of a whole page of photos.
    """
    removed = 0
    seen = set()
    for _ in range(max(0, min(int(limit), _MAX_PHOTOS_TO_DELETE))):
        raw = check_rpc_result(conn.send(GetUserPhotos(limit=1).serialize()),
                               "photos.getUserPhotos")
        photo = _first_photo_ref(raw)
        if photo is None:
            break
        if photo[0] in seen:
            # The server handed back a photo it has already been asked to
            # delete: going round again would only repeat the request.
            log.warning("Profile photo %d is still listed after deletion", photo[0])
            break
        seen.add(photo[0])

        answer = check_rpc_result(conn.send(DeletePhotos([photo]).serialize()),
                                  "photos.deletePhotos")
        if _vector_length(answer) == 0:
            log.warning("photos.deletePhotos deleted nothing for %d", photo[0])
            break
        removed += 1

    log.info("Profile photos deleted: %d", removed)
    return removed


def _first_photo_ref(raw: bytes) -> Optional[Tuple[int, int, bytes]]:
    """``(id, access_hash, file_reference)`` of the first photo in a
    ``photos.Photos`` answer, or None when there is none.

    photos.photos#8dca6aa5 photos:Vector<Photo> users:Vector<User>
    photos.photosSlice#15051f54 count:int photos:Vector<Photo> users:Vector<User>
    photo#fb197a65 flags:# ... id:long access_hash:long file_reference:bytes ...
    """
    r = TLReader(raw)
    cid = r.uint32()
    if cid == schema.PHOTOS_PHOTOS_SLICE:
        r.int32()  # count of all photos
    elif cid != schema.PHOTOS_PHOTOS:
        raise ValueError(f"Unexpected photos.getUserPhotos answer: 0x{cid:08X}")
    if r.uint32() != VECTOR_MAGIC:
        raise ValueError("photos.getUserPhotos: photos vector expected")
    if r.int32() <= 0:
        return None

    photo_cid = r.uint32()
    if photo_cid == schema.PHOTO_EMPTY:
        return None
    if photo_cid != schema.PHOTO:
        raise ValueError(f"Unexpected photo constructor: 0x{photo_cid:08X}")
    r.int32()  # flags
    photo_id = r.int64()
    access_hash = r.int64()
    file_reference = r.string()
    return photo_id, access_hash, file_reference


def _vector_length(raw: bytes) -> int:
    """Length of a boxed vector answer (``Vector<long>``), -1 if not one."""
    if len(raw) < 8 or int.from_bytes(raw[:4], "little") != VECTOR_MAGIC:
        return -1
    return int.from_bytes(raw[4:8], "little", signed=True)


def _update_profile(conn: AuthConnection,
                    first_name: str = None,
                    last_name: str = None,
                    about: str = None):
    """Update profile fields via account.updateProfile."""
    req = UpdateProfile(
        first_name=first_name,
        last_name=last_name,
        about=about,
    )
    result = conn.send(req.serialize())
    check_rpc_result(result, "account.updateProfile")


def _update_username(conn: AuthConnection, username: str):
    """Update username via account.updateUsername."""
    req = UpdateUsername(username=username)
    result = conn.send(req.serialize())
    check_rpc_result(result, "account.updateUsername")


def _upload_profile_photo(conn: AuthConnection, photo_path: str,
                          session_path: str = None):
    """Upload and set profile photo via photos.uploadProfilePhoto."""
    from multogram_messenger.telegram.actions.file_transfer import (
        upload_file as parallel_upload,
    )
    from multogram_messenger.telegram.actions.file_transfer import (
        upload_file_single,
    )
    from multogram_messenger.telegram.actions.media_cache import (
        get_media_cache,
    )

    path = paths.sendable(photo_path)
    if not path.exists():
        raise ValueError(f"Photo file not found: {photo_path}")

    # Process photo (resize/convert via cache)
    cache = get_media_cache()
    cached_path, w, h = cache.get_photo(str(path))

    # Upload file
    if session_path:
        file_bytes = parallel_upload(session_path, str(cached_path),
                                     file_name=path.stem + ".jpg",
                                     home_conn=conn)
    else:
        file_bytes = upload_file_single(conn, str(cached_path),
                                        file_name=path.stem + ".jpg")

    # photos.uploadProfilePhoto#0388a3b5 flags:# fallback:flags.3?true
    #   bot:flags.5?InputUser file:flags.0?InputFile ... = photos.Photo
    flags = 1  # flags.0 = file present
    req = (TL.int32(schema.PHOTOS_UPLOAD_PROFILE_PHOTO)
           + TL.int32(flags)
           + file_bytes)
    result = conn.send(req)
    check_rpc_result(result, "photos.uploadProfilePhoto")

    log.info("Profile photo uploaded: %s", photo_path)
