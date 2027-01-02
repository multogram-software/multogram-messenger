# Security

Please report vulnerabilities privately, not in a public issue: [through GitHub](https://github.com/multogram-software/multogram-messenger/security/advisories/new) or by e-mail to **support@multogram.com**.

**A session file is the account.** Whoever has it can read and write in your name. Never attach `.session` or `.json` files, login codes, passwords, `api_hash` or proxy credentials to an issue. The log (`messenger.log`) holds no messages, but it does name your session files, and those are often phone numbers: read it before you post it.

## What protects your accounts

- The server listens on `127.0.0.1` only. Listening on another address requires a token of at least 16 characters.
- Every launch makes a new access token. The window trades it for a cookie that scripts cannot read.
- Requests from other sites, and from names that merely resolve to your computer, are refused.
- The page runs its own scripts only and loads nothing from the internet.
- The page can send and save files only in the messenger's own folder, so a malicious message cannot reach the rest of your disk.
- The list of Telegram versions downloaded once a day is signed. A list that was changed on the way, or is older than the one in use, is not taken.
- A new version is installed from the window only when you press the button, and only if its checksums are signed with a key that is not kept on GitHub. Somebody who got into this repository could not send you a program that way.

## What the app connects to

| Where | When | How |
|---|---|---|
| Telegram | While an account is open | Through the proxy of the account |
| `raw.githubusercontent.com` | Once a day, can be turned off in the settings | Directly: GitHub sees your IP address and nothing about your accounts |
| `github.com` | When you look at a new version of the messenger or download it | Directly |
| `huggingface.co` | When you download a language pack | Directly |

## What is not protected

- Session files are stored as they are, not encrypted. Anyone who can read your user folder can use them.
- Serving the messenger beyond your computer without HTTPS exposes the token and your chats to the network.

## Checking a download

Release files are built by GitHub Actions from the tagged source. To verify one:

```text
gh attestation verify FILE --repo multogram-software/multogram-messenger
```

`SHA256SUMS` of a release lists the checksums of its files, and `SHA256SUMS.sig` is our Ed25519 signature of that list. The public key is in [`updates/release.py`](multogram_messenger/updates/release.py). The messenger checks both by itself before it installs an update.
