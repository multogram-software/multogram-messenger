# Contributing

Bug reports and fixes are welcome. Before a large change, open an issue so nobody works in vain.

## Run from source

Python 3.10 or newer:

```text
git clone https://github.com/multogram-software/multogram-messenger
cd multogram-messenger
pip install -e .[dev]
python -m multogram_messenger --verbose
```

`--data FOLDER` keeps test accounts away from your real ones. Checks: `python -m pytest`.

## Where things are

| Folder | What it is |
|---|---|
| `multogram_messenger/identity` | How a session introduces itself to Telegram |
| `multogram_messenger/layers` | Which API layer goes with which version of Telegram |
| `multogram_messenger/updates` | New versions of the messenger: trust, download, taking the place of the old one |
| `multogram_messenger/messenger` | Open sessions, the table of requests, sign-in |
| `multogram_messenger/server` | The local server: access, files, sockets |
| `multogram_messenger/standalone` | Parts of the page made for this repository |
| `multogram_messenger/telegram` | MTProto and Telegram requests · **exported** |
| `multogram_messenger/tinyasr` | Speech to text with TinyASR: its packs and how they are run |
| `multogram_messenger/web` | The page · **exported** |

The two exported folders come from the messenger built into Multogram, so both get every fix. The next export overwrites them. Pull requests to these folders are still welcome: we apply the change to the main source, and it returns here with the next release, credited to you.

## New layers of Telegram

They need no pull request. A scheduled job takes a signed list of versions and layers, checks it, runs the tests and commits `layers/updates.json` with the tables in both READMEs. If you change which requests or objects of Telegram the code uses, run `python scripts/surface.py`: a new layer is only allowed for the exact set it was compared with.

## Rules

- No `api_id` or `api_hash` in the code, no session files, no real phone numbers.
- Nothing that sends in bulk, inflates counters, registers accounts or gets around Telegram's limits.
- A change of behaviour comes with a test.
- Pull requests need the [contributor agreement](CLA.md).
