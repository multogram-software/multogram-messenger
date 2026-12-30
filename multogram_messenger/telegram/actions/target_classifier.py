"""Tell a Telegram id from a phone number when both are bare digits.

A ten-digit number that begins with 47 is a well-formed Norwegian mobile number and a perfectly
valid Telegram peer id at the same time, so no single rule can separate
the two without being wrong somewhere. Guessing by country code alone
made every id whose leading digits happen to spell a calling code
unreachable — a group could not be addressed by the id its own dialog
list reports.

So the question is answered by weighing independent signals and keeping
the evidence, rather than by one hand-tuned test:

``shape``
    A ``+`` prefix, or any separator, can only be a phone. A leading zero
    can only be a phone too — ids never carry one.
``magnitude``
    A value above the highest id Telegram has allocated cannot be an id.
``acquaintance``
    A value the calling session already knows as a peer **is** that peer.
    This is evidence rather than inference, so it outranks everything
    below it; the resolver supplies it because it is the component that
    holds the dialog cache.
``numbering``
    The digits are checked against a real numbering plan. When the
    ``phonenumbers`` package (Google's libphonenumber) is installed it
    validates against the operator-level plan of the matched country,
    which is the most complete source available. Without it, the built-in
    E.164 table below is used: country calling code, total length, and
    the structural rules of the ambiguous codes.

The result carries a confidence and the reasons behind it, so a caller
that must explain its choice — or log why a target resolved the way it
did — has the material to do so.
"""

from __future__ import annotations

import logging
from typing import Callable, Dict, List, Optional

log = logging.getLogger(__name__)

# libphonenumber is optional: present, it decides the numbering signal;
# absent, the table below does. Nothing else changes.
try:                                            # pragma: no cover
    import phonenumbers as _phonenumbers
except ImportError:                             # pragma: no cover
    _phonenumbers = None


# A run of digits that both readings fit. Resolution decides, not the
# classifier: the id is looked up first, and the phone reading is the
# fallback when no such peer exists.
AMBIGUOUS = "ambiguous"


class Classification:
    """What a run of digits turned out to be, and why."""

    __slots__ = ("kind", "confidence", "reasons")

    def __init__(self, kind: str, confidence: float, reasons: List[str]):
        self.kind = kind
        self.confidence = confidence
        self.reasons = reasons

    @property
    def is_phone(self) -> bool:
        return self.kind == "phone"

    @property
    def is_ambiguous(self) -> bool:
        return self.kind == AMBIGUOUS

    def __repr__(self) -> str:                  # pragma: no cover
        return (f"Classification(kind={self.kind!r}, "
                f"confidence={self.confidence:.2f}, "
                f"reasons={self.reasons})")


# Country calling codes mapped to valid total digit lengths (min, max).
# Source: ITU-T E.164 allocation. Covers all assigned country codes.
# Format: {code_str: (min_total_digits, max_total_digits)}
_COUNTRY_CODE_LENGTHS: Dict[str, tuple] = {
    # 1-digit codes
    "1": (11, 11),    # NANP: US, Canada, Caribbean
    "7": (11, 11),    # Russia, Kazakhstan
    # 2-digit codes
    "20": (12, 12),   # Egypt
    "27": (11, 11),   # South Africa
    "30": (12, 12),   # Greece
    "31": (11, 11),   # Netherlands
    "32": (11, 12),   # Belgium
    "33": (11, 11),   # France
    "34": (11, 11),   # Spain
    "36": (11, 11),   # Hungary
    "39": (11, 13),   # Italy
    "40": (11, 11),   # Romania
    "41": (11, 12),   # Switzerland
    "43": (11, 13),   # Austria
    "44": (12, 12),   # UK
    "45": (10, 10),   # Denmark
    "46": (11, 13),   # Sweden
    "47": (10, 10),   # Norway
    "48": (11, 11),   # Poland
    "49": (11, 14),   # Germany
    "51": (11, 11),   # Peru
    "52": (12, 12),   # Mexico
    "53": (10, 10),   # Cuba
    "54": (12, 13),   # Argentina
    "55": (12, 13),   # Brazil
    "56": (11, 11),   # Chile
    "57": (12, 12),   # Colombia
    "58": (12, 12),   # Venezuela
    "60": (11, 12),   # Malaysia
    "61": (11, 11),   # Australia
    "62": (11, 14),   # Indonesia
    "63": (12, 12),   # Philippines
    "64": (10, 12),   # New Zealand
    "65": (10, 10),   # Singapore
    "66": (11, 11),   # Thailand
    "81": (12, 13),   # Japan
    "82": (12, 13),   # South Korea
    "84": (11, 12),   # Vietnam
    "86": (13, 13),   # China
    "90": (12, 12),   # Turkey
    "91": (12, 12),   # India
    "92": (12, 12),   # Pakistan
    "93": (11, 12),   # Afghanistan
    "94": (11, 11),   # Sri Lanka
    "95": (10, 12),   # Myanmar
    "98": (12, 12),   # Iran
    # 3-digit codes (selected — all assigned ITU codes)
    "211": (12, 12),  # South Sudan
    "212": (12, 12),  # Morocco
    "213": (12, 12),  # Algeria
    "216": (11, 11),  # Tunisia
    "218": (12, 12),  # Libya
    "220": (10, 10),  # Gambia
    "221": (12, 12),  # Senegal
    "222": (11, 11),  # Mauritania
    "223": (11, 11),  # Mali
    "224": (12, 12),  # Guinea
    "225": (12, 12),  # Ivory Coast
    "226": (11, 11),  # Burkina Faso
    "227": (11, 11),  # Niger
    "228": (11, 11),  # Togo
    "229": (11, 11),  # Benin
    "230": (11, 11),  # Mauritius
    "231": (11, 11),  # Liberia
    "232": (11, 11),  # Sierra Leone
    "233": (12, 12),  # Ghana
    "234": (13, 13),  # Nigeria
    "235": (11, 11),  # Chad
    "236": (11, 11),  # Central African Republic
    "237": (11, 12),  # Cameroon
    "238": (10, 10),  # Cape Verde
    "239": (10, 10),  # Sao Tome
    "240": (12, 12),  # Equatorial Guinea
    "241": (11, 11),  # Gabon
    "242": (12, 12),  # Congo
    "243": (12, 12),  # DR Congo
    "244": (12, 12),  # Angola
    "245": (10, 10),  # Guinea-Bissau
    "246": (10, 10),  # Diego Garcia
    "247": (7, 7),    # Ascension
    "248": (10, 10),  # Seychelles
    "249": (12, 12),  # Sudan
    "250": (12, 12),  # Rwanda
    "251": (12, 12),  # Ethiopia
    "252": (11, 12),  # Somalia
    "253": (11, 11),  # Djibouti
    "254": (12, 12),  # Kenya
    "255": (12, 12),  # Tanzania
    "256": (12, 12),  # Uganda
    "257": (11, 11),  # Burundi
    "258": (12, 12),  # Mozambique
    "260": (12, 12),  # Zambia
    "261": (12, 12),  # Madagascar
    "262": (12, 12),  # Reunion/Mayotte
    "263": (12, 12),  # Zimbabwe
    "264": (11, 12),  # Namibia
    "265": (12, 12),  # Malawi
    "266": (11, 11),  # Lesotho
    "267": (11, 11),  # Botswana
    "268": (11, 11),  # Eswatini
    "269": (10, 10),  # Comoros
    "290": (7, 7),    # Saint Helena
    "291": (10, 10),  # Eritrea
    "297": (10, 10),  # Aruba
    "298": (9, 9),    # Faroe Islands
    "299": (9, 9),    # Greenland
    "350": (11, 11),  # Gibraltar
    "351": (12, 12),  # Portugal
    "352": (11, 12),  # Luxembourg
    "353": (11, 12),  # Ireland
    "354": (10, 10),  # Iceland
    "355": (11, 12),  # Albania
    "356": (11, 11),  # Malta
    "357": (11, 11),  # Cyprus
    "358": (11, 13),  # Finland
    "359": (11, 12),  # Bulgaria
    "370": (11, 11),  # Lithuania
    "371": (11, 11),  # Latvia
    "372": (11, 12),  # Estonia
    "373": (11, 11),  # Moldova
    "374": (11, 11),  # Armenia
    "375": (12, 12),  # Belarus
    "376": (9, 12),   # Andorra
    "377": (11, 12),  # Monaco
    "378": (12, 13),  # San Marino
    "380": (12, 12),  # Ukraine
    "381": (11, 12),  # Serbia
    "382": (11, 12),  # Montenegro
    "383": (11, 11),  # Kosovo
    "385": (11, 12),  # Croatia
    "386": (11, 11),  # Slovenia
    "387": (11, 11),  # Bosnia
    "389": (11, 11),  # North Macedonia
    "420": (12, 12),  # Czech Republic
    "421": (12, 12),  # Slovakia
    "423": (12, 12),  # Liechtenstein
    "500": (8, 8),    # Falkland Islands
    "501": (10, 10),  # Belize
    "502": (11, 11),  # Guatemala
    "503": (11, 11),  # El Salvador
    "504": (11, 11),  # Honduras
    "505": (11, 11),  # Nicaragua
    "506": (11, 11),  # Costa Rica
    "507": (10, 11),  # Panama
    "508": (9, 9),    # Saint Pierre
    "509": (11, 11),  # Haiti
    "590": (12, 12),  # Guadeloupe
    "591": (11, 11),  # Bolivia
    "592": (10, 10),  # Guyana
    "593": (12, 12),  # Ecuador
    "594": (12, 12),  # French Guiana
    "595": (12, 12),  # Paraguay
    "596": (12, 12),  # Martinique
    "597": (10, 10),  # Suriname
    "598": (11, 11),  # Uruguay
    "599": (10, 11),  # Curacao/BES islands
    "670": (11, 12),  # East Timor
    "672": (9, 9),    # Norfolk Island
    "673": (10, 10),  # Brunei
    "674": (10, 10),  # Nauru
    "675": (11, 11),  # Papua New Guinea
    "676": (8, 8),    # Tonga
    "677": (10, 10),  # Solomon Islands
    "678": (10, 10),  # Vanuatu
    "679": (10, 10),  # Fiji
    "680": (10, 10),  # Palau
    "681": (9, 9),    # Wallis & Futuna
    "682": (8, 8),    # Cook Islands
    "683": (7, 7),    # Niue
    "685": (10, 10),  # Samoa
    "686": (11, 11),  # Kiribati
    "687": (9, 9),    # New Caledonia
    "688": (8, 8),    # Tuvalu
    "689": (9, 9),    # French Polynesia
    "690": (7, 7),    # Tokelau
    "691": (10, 10),  # Micronesia
    "692": (10, 10),  # Marshall Islands
    "850": (13, 13),  # North Korea
    "852": (11, 11),  # Hong Kong
    "853": (11, 11),  # Macau
    "855": (11, 12),  # Cambodia
    "856": (12, 12),  # Laos
    "880": (13, 13),  # Bangladesh
    "886": (12, 12),  # Taiwan
    "960": (10, 10),  # Maldives
    "961": (11, 11),  # Lebanon
    "962": (12, 12),  # Jordan
    "963": (12, 12),  # Syria
    "964": (13, 13),  # Iraq
    "965": (11, 11),  # Kuwait
    "966": (12, 12),  # Saudi Arabia
    "967": (12, 12),  # Yemen
    "968": (11, 11),  # Oman
    "970": (12, 12),  # Palestine
    "971": (12, 12),  # UAE
    "972": (12, 12),  # Israel
    "973": (11, 11),  # Bahrain
    "974": (11, 11),  # Qatar
    "975": (11, 11),  # Bhutan
    "976": (11, 11),  # Mongolia
    "977": (13, 13),  # Nepal
    "992": (12, 12),  # Tajikistan
    "993": (11, 11),  # Turkmenistan
    "994": (12, 12),  # Azerbaijan
    "995": (12, 12),  # Georgia
    "996": (12, 12),  # Kyrgyzstan
    "998": (12, 12),  # Uzbekistan
}

# Max possible Telegram user ID (upper bound for near future).
# IDs are sequential; as of 2025 the max is ~9 billion.
# We use 11 billion as a safe upper bound (covers growth through ~2027).
# Any numeric value above this cannot be a Telegram user ID.
_MAX_TELEGRAM_ID = 11_000_000_000


def _validate_phone_structure(digits: str, country_code: str) -> bool:
    """Apply structural rules for country codes to minimize false positives.

    For 1-digit codes (+1 NANP, +7 Russia) we validate the national number
    format. Any structurally valid +1 number is > 12 billion and any valid
    +7 number is > 71 billion — both well above current Telegram IDs (~9B).

    For 2-3 digit codes, length match alone is sufficient since the resulting
    numeric values are always beyond Telegram ID ranges.

    Returns True if the number passes structural validation.
    """
    national = digits[len(country_code):]

    if country_code == "1":
        # NANP (US/Canada/Caribbean): 1 + NPA(3) + NXX(3) + XXXX(4)
        # NPA (area code): first digit must be 2-9
        # NXX (exchange): first digit must be 2-9
        if len(national) != 10:
            return False
        if national[0] in "01":
            return False
        if national[3] in "01":
            return False
        return True

    if country_code == "7":
        # Russia/Kazakhstan: 7 + 10 digits
        # National number never starts with 0
        if len(national) != 10:
            return False
        if national[0] == "0":
            return False
        return True

    # 2-3 digit codes: length match is sufficient
    return True


# ===================================================================
# Numbering-plan signal
# ===================================================================

def _numbering_confidence(digits: str) -> float:
    """How strongly a real numbering plan claims these digits.

    Returns a value in ``[0, 1]``: ``0`` means no plan recognises them.
    """
    if _phonenumbers is not None:
        try:
            parsed = _phonenumbers.parse("+" + digits, None)
        except Exception:                       # noqa: BLE001
            parsed = None
        if parsed is not None:
            try:
                if _phonenumbers.is_valid_number(parsed):
                    kind = _phonenumbers.number_type(parsed)
                    mobile = (
                        _phonenumbers.PhoneNumberType.MOBILE,
                        _phonenumbers.PhoneNumberType.FIXED_LINE_OR_MOBILE,
                    )
                    # Telegram accounts live on mobile numbers, so a valid
                    # mobile line is the strongest reading of the digits;
                    # a valid landline is still a number, just a less
                    # likely one to be handed to this module.
                    return 0.95 if kind in mobile else 0.75
                if _phonenumbers.is_possible_number(parsed):
                    return 0.5
                return 0.0
            except Exception:                   # noqa: BLE001
                pass

    length = len(digits)
    if length > 15 or length < 7:
        return 0.0
    for prefix_len in (3, 2, 1):
        if length < prefix_len:
            continue
        prefix = digits[:prefix_len]
        bounds = _COUNTRY_CODE_LENGTHS.get(prefix)
        if not bounds:
            continue
        min_len, max_len = bounds
        if min_len <= length <= max_len and _validate_phone_structure(
                digits, prefix):
            return 0.7
        break
    return 0.0


# ===================================================================
# Entry point
# ===================================================================

# A numbering-plan match alone decides the answer only above this bar.
# Below it the digits stay an id, which is what the action schemas
# document a bare number to be.
_PHONE_THRESHOLD = 0.7


def classify_numeric_target(
    raw: str,
    digits: str,
    known_id: Optional[Callable[[int], bool]] = None,
) -> Classification:
    """Decide whether ``digits`` names a phone number or a Telegram id.

    Args:
        raw: The target exactly as the caller wrote it — separators and
            all, because their presence is itself a signal.
        digits: ``raw`` reduced to digits.
        known_id: Optional predicate answering "is this id a peer this
            session already knows". Supplied by the resolver, which owns
            the dialog cache; omitted, the acquaintance signal is simply
            not available.

    Returns:
        A :class:`Classification`. Ambiguity resolves to ``"id"``: that is
        what the documented contract says a bare number is.
    """
    reasons: List[str] = []

    if not digits:
        return Classification("id", 0.0, ["empty"])

    # ── shape ────────────────────────────────────────────────────────
    if raw.strip().startswith("+"):
        return Classification("phone", 1.0, ["explicit + prefix"])
    if digits != raw.strip():
        return Classification("phone", 1.0, ["separators cannot occur in an id"])
    if digits[0] == "0":
        return Classification("phone", 1.0, ["leading zero cannot occur in an id"])

    # ── magnitude ────────────────────────────────────────────────────
    try:
        value = int(digits)
    except ValueError:
        return Classification("id", 0.0, ["not a number"])
    if value > _MAX_TELEGRAM_ID:
        return Classification("phone", 1.0, ["above the highest allocated id"])

    # ── acquaintance ─────────────────────────────────────────────────
    if known_id is not None:
        try:
            if known_id(value):
                return Classification(
                    "id", 1.0, ["already known to this session as a peer"])
            reasons.append("not among the peers this session knows")
        except Exception as exc:                # noqa: BLE001
            log.debug("known_id predicate failed for %s: %s", digits, exc)

    # ── numbering plan ───────────────────────────────────────────────
    confidence = _numbering_confidence(digits)
    source = "libphonenumber" if _phonenumbers is not None else "E.164 table"
    if confidence >= _PHONE_THRESHOLD:
        # A numbering plan claims the digits, and they are small enough to
        # be an id as well. Nothing here can separate the two, so say so
        # rather than pick: the resolver settles it by looking the id up,
        # which is evidence instead of another guess.
        reasons.append(f"{source} accepts it as a number, "
                       f"and it is small enough to be an id")
        return Classification(AMBIGUOUS, confidence, reasons)

    if confidence:
        reasons.append(f"{source} finds it only possible, not valid")
    else:
        reasons.append(f"{source} does not recognise it")
    return Classification("id", 1.0 - confidence, reasons)
