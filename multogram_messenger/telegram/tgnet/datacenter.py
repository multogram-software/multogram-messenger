"""
Datacenter + RSA keyring.

Mirrors ``org.telegram.tgnet.Datacenter`` and the ``public_keys[]`` list
hard-coded in ``libtmessages.49.so :: jni/tgnet/ConnectionsManager.cpp``.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from typing import List, Optional

from Crypto.PublicKey import RSA

from multogram_messenger.telegram.tgnet.tl.primitives import TL


@dataclass
class RSAKey:
    """Wraps a PEM-encoded RSA public key; auto-computes the MTProto fingerprint."""
    pem:         bytes
    n:           int = field(init=False)
    e:           int = field(init=False)
    fingerprint: int = field(init=False)

    def __post_init__(self):
        key = RSA.import_key(self.pem)
        self.n, self.e = key.n, key.e
        # fingerprint := low 64 bits of SHA1(TL_string(n_be) || TL_string(e_be))
        nb = self.n.to_bytes((self.n.bit_length() + 7) // 8, "big")
        eb = self.e.to_bytes((self.e.bit_length() + 7) // 8, "big")
        fp = hashlib.sha1(TL.string(nb) + TL.string(eb)).digest()[-8:]
        self.fingerprint = int.from_bytes(fp, "little", signed=False)


# Production key hard-coded in tgnet.  Fingerprint = 0xD09D1D85DE64FD85.
PRODUCTION_KEYS: List[RSAKey] = [
    RSAKey(b"""-----BEGIN RSA PUBLIC KEY-----
MIIBCgKCAQEA6LszBcC1LGzyr992NzE0ieY+BSaOW622Aa9Bd4ZHLl+TuFQ4lo4g
5nKaMBwK/BIb9xUfg0Q29/2mgIR6Zr9krM7HjuIcCzFvDtr+L0GQjae9H0pRB2OO
62cECs5HKhT5DZ98K33vmWiLowc621dQuwKWSQKjWf50XYFw42h21P2KXUGyp2y/
+aEyZ+uVgLLQbRA1dEjSDZ2iGRy12Mk5gpYc397aYp438fsJoHIgJ2lgMv5h7WY9
t6N/byY9Nw9p21Og3AoXSL2q/2IJ1WRUhebgAdGVMlV1fkuOQoEzR7EdpqtQD9Cs
5+bfo3Nhmcyvk5ftB0WkJ9z6bNZ7yxrP8wIDAQAB
-----END RSA PUBLIC KEY-----"""),
]


@dataclass
class Datacenter:
    id:   int
    ip:   str
    port: int
    keys: List[RSAKey] = field(default_factory=lambda: PRODUCTION_KEYS)

    # Same defaults tgnet ships with:
    #   TMessagesProj/jni/tgnet/ConnectionsManager.cpp :: public_addresses_v4.
    PRESET_IPS = {
        1: "149.154.175.50",
        2: "149.154.167.50",
        3: "149.154.175.100",
        4: "149.154.167.91",
        5: "91.108.56.190",
    }

    @classmethod
    def preset(cls, dc_id: int, port: int = 443) -> "Datacenter":
        return cls(id=dc_id, ip=cls.PRESET_IPS[dc_id], port=port)

    def key_for_fingerprint(self, fps: List[int]) -> Optional[RSAKey]:
        for k in self.keys:
            if k.fingerprint in fps:
                return k
        return None
