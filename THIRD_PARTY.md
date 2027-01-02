# Third-party software

Multogram Messenger is licensed under AGPL-3.0-only ([LICENSE](LICENSE)). It includes the work of others under their own licences.

## Included in this repository

`multogram_messenger/web/js/lib/`

| Software | Copyright | Licence |
|---|---|---|
| [jQuery](https://jquery.com) 3.6.0 | OpenJS Foundation and other contributors | MIT |
| [emoji-mart](https://github.com/missive/emoji-mart) and its data | Missive | MIT |
| [lottie-web](https://github.com/airbnb/lottie-web) | Airbnb | MIT |
| [Tiptap](https://github.com/ueberdosis/tiptap) 2 | Tiptap GmbH | MIT |
| [ProseMirror](https://prosemirror.net) (part of Tiptap's bundle) | Marijn Haverbeke and others | MIT |
| [linkifyjs](https://linkify.js.org) (part of Tiptap's bundle) | Hypercontext, Inc. | MIT |

`media-viewer.js` and `message-disintegrate.js` in the same folder are this project's own.

`multogram_messenger/tinyasr/`

| Software | Copyright | Licence |
|---|---|---|
| [TinyASR](https://github.com/dkaraush/tinyasr) (`tinyasr.wasm`, unchanged) | its authors | Apache-2.0 ([copy](multogram_messenger/tinyasr/LICENSE)) |
| [Silero VAD](https://github.com/snakers4/silero-vad) (`silero_vad.onnx.gz`, as it comes with TinyASR) | Silero Team | MIT |

The Python files in the same folder are this project's own.

## Installed with the package

| Software | Licence |
|---|---|
| [aiohttp](https://github.com/aio-libs/aiohttp) | Apache-2.0 |
| [PyCryptodome](https://github.com/Legrandin/pycryptodome) | BSD-2-Clause and public domain |
| [TgCrypto-pyrofork](https://pypi.org/project/TgCrypto-pyrofork/) | LGPL-3.0-or-later |
| [python-socks](https://github.com/romis2012/python-socks) | Apache-2.0 |
| [Pillow](https://python-pillow.org) | MIT-CMU |
| [phonenumbers](https://github.com/daviddrysdale/python-phonenumbers) | Apache-2.0 |
| [tzdata](https://github.com/python/tzdata) | Apache-2.0 |
| [Wasmtime](https://github.com/bytecodealliance/wasmtime-py), © Bytecode Alliance | Apache-2.0 with LLVM exception |
| [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp), © 2026 The transcribe.cpp authors | MIT |
| [ggml](https://github.com/ggml-org/ggml) (part of transcribe.cpp), © 2023-2026 The ggml authors | MIT |
| [miniz](https://github.com/richgel999/miniz) (part of transcribe.cpp), © 2013-2014 RAD Game Tools and Valve Software, © 2010-2014 Rich Geldreich and Tenacious Software LLC | MIT |
| [Silero VAD](https://github.com/snakers4/silero-vad) (part of transcribe.cpp), © 2020-present Silero Team | MIT |

## Downloaded when you ask for it

Language packs for speech to text come from Hugging Face, unchanged. They are not part of the package.

| Pack | Model | Authors | Licence |
|---|---|---|---|
| 37 packs, 73 languages | [TinyASR](https://huggingface.co/TelegramMessenger/TinyASR), trained mainly on [YODAS v3](https://huggingface.co/datasets/espnet/yodas3) ([CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)) | published by Telegram | Apache-2.0 |
| Russian, Ukrainian, English and 22 more | [Parakeet Ultra](https://huggingface.co/handy-computer/parakeet-ultra-gguf) | moondream, NVIDIA | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Hindi, Indonesian, Turkish and 11 more | [Rumble 2 Flash](https://huggingface.co/nicolamanzini/Rumble-2-Flash-transcribe-cpp-GGUF) | Reson8, Qwen | Apache-2.0 |
| Kazakh, Uzbek, Kyrgyz and 8 more | [GigaAM Multilingual v2](https://huggingface.co/handy-computer/gigaam-multilingual-v2-e2e-rnnt-gguf) | Sber AI | MIT |

## The MIT licence

The software marked MIT above is distributed under these terms, with the copyright notices of its authors:

> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
