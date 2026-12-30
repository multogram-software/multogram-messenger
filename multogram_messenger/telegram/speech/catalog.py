"""The language packs on offer.

A pack is one model file. Each is pinned to a revision and a SHA-256, so what
runs is exactly what was measured, whatever happens to the repository.

The order matters: for a language several packs know, the first is the best.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Optional, Tuple

_HUB = 'https://huggingface.co'


@dataclass(frozen=True)
class Pack:
    id: str
    repository: str
    revision: str
    file: str
    size: int
    sha256: str
    languages: Tuple[str, ...]
    #: Whether the model has to be told the language. The others hear it
    #: themselves, and a wrong guess would only harm.
    needs_language: bool
    #: Whose work it is — shown to the user next to the pack.
    model: str
    authors: str
    license: str

    @property
    def url(self) -> str:
        return f'{_HUB}/{self.repository}/resolve/{self.revision}/{self.file}'

    @property
    def page(self) -> str:
        return f'{_HUB}/{self.repository}'


PACKS: Tuple[Pack, ...] = (
    Pack(
        id='europe',
        repository='handy-computer/parakeet-ultra-gguf',
        revision='a1539be1b849ea7463b88343e5277b373d0c4ea9',
        file='parakeet-ultra-Q4_K_M.gguf',
        size=486_280_096,
        sha256='c69b7a5f9071a7afd8a1818ef7ae542c386c4b01ed0cac380c19a99947646bf9',
        languages=('ru', 'uk', 'en', 'de', 'fr', 'es', 'it', 'pt', 'pl', 'nl',
                   'cs', 'sk', 'sl', 'hr', 'bg', 'ro', 'hu', 'el', 'lt', 'lv',
                   'et', 'fi', 'sv', 'da', 'mt'),
        needs_language=False,
        model='Parakeet Ultra',
        authors='moondream, NVIDIA',
        license='CC BY 4.0',
    ),
    Pack(
        id='asia',
        repository='nicolamanzini/Rumble-2-Flash-transcribe-cpp-GGUF',
        revision='16579a78af16f526b0a949f8616d6038901686b0',
        file='Rumble-2-Flash-Q8_0.gguf',
        size=557_329_984,
        sha256='bef26807d155ddb50a92aac5c985d51e7cd9206e311b51d640482d1d3e5431af',
        languages=('hi', 'id', 'tr', 'ar', 'fa', 'vi', 'th', 'zh', 'yue', 'ja',
                   'ko', 'ms', 'fil', 'mk'),
        needs_language=True,
        model='Rumble 2 Flash',
        authors='Reson8, Qwen',
        license='Apache 2.0',
    ),
    Pack(
        id='central-asia',
        repository='handy-computer/gigaam-multilingual-v2-e2e-rnnt-gguf',
        revision='900498822f139362454a97a487a9e9778ca57b01',
        file='gigaam-multilingual-v2-e2e-rnnt-Q4_K_M.gguf',
        size=465_101_952,
        sha256='787de12c943d14c947376447260da75272e92a1ff3eb981203b3985fb82379b6',
        languages=('kk', 'uz', 'ky', 'tg', 'az', 'hy', 'ka', 'be', 'tk', 'tt',
                   'ba'),
        needs_language=True,
        model='GigaAM Multilingual v2',
        authors='Sber AI',
        license='MIT',
    ),
)


def find_pack(pack_id: str) -> Optional[Pack]:
    return next((pack for pack in PACKS if pack.id == pack_id), None)
