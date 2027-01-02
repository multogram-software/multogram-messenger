<p align="center">
  <a href="https://github.com/multogram-software/multogram-messenger/releases/latest"><img src="docs/cover.webp" alt="Multogram Messenger, an open-source Telegram client: all your accounts in one window, a proxy for each, voice to text" width="100%"></a>
</p>

<h1 align="center">Multogram Messenger</h1>

<p align="center"><b>An open-source Telegram client for multiple accounts.</b><br>Open them all in one window, each through its own proxy.</p>

<p align="center">
  <a href="https://github.com/multogram-software/multogram-messenger/releases/latest"><img src="https://img.shields.io/badge/Download-Windows-E119DC?style=for-the-badge&labelColor=2A1247" alt="Download Windows"></a>
  <a href="https://github.com/multogram-software/multogram-messenger/releases/latest"><img src="https://img.shields.io/badge/Download-macOS-E119DC?style=for-the-badge&labelColor=2A1247" alt="Download macOS"></a>
  <a href="https://github.com/multogram-software/multogram-messenger/releases/latest"><img src="https://img.shields.io/badge/Download-Linux-E119DC?style=for-the-badge&labelColor=2A1247" alt="Download Linux"></a>
</p>

<p align="center">
  <a href="https://github.com/multogram-software/multogram-messenger/releases/latest"><img src="https://img.shields.io/github/v/release/multogram-software/multogram-messenger?color=E119DC&label=version" alt="Latest release"></a>
  <a href="https://github.com/multogram-software/multogram-messenger/actions/workflows/check.yml"><img src="https://github.com/multogram-software/multogram-messenger/actions/workflows/check.yml/badge.svg" alt="Checks"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-555" alt="AGPL-3.0"></a>
</p>

<p align="center">
  <a href="#download">Download</a> ·
  <a href="#add-your-accounts">Add accounts</a> ·
  <a href="#features">Features</a> ·
  <a href="#your-sessions-stay-yours">Safety</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="README.ru.md">Русский</a>
</p>

---

Multogram Messenger keeps many Telegram accounts open at the same time. Drop in `.session` and `.json` files from Telethon or Pyrogram, or sign in by phone. Then switch between accounts in one click while the others stay online. It is free and runs on Windows, macOS and Linux.

## Why use it

- **All accounts in one window.** No signing out, no second app, no browser profiles.
- **A separate proxy for each account.** SOCKS5 or HTTP. If a proxy stops working, its account goes offline. It never falls back to your own address.
- **Opens `.session` files.** Telethon and Pyrogram, one pair or a whole folder at once.
- **Turns voice messages into text.** On your own computer, in 75 languages. You can dictate too.
- **Records video messages.** A circle, a heart, a hexagon or a rounded square, from one camera or from two at once.
- **No server in between.** The app talks to Telegram directly. No sign-up, no telemetry.
- **Keeps each account's own device.** An account connects as the client named in its `.json`. Nothing is made up.

<p align="center">
  <img src="docs/chat.webp" alt="Six Telegram accounts in one window: account list on the left, chats and a group conversation" width="100%">
</p>

> [!NOTE]
> This is an unofficial app that uses the Telegram API. It is not affiliated with Telegram.

## Download

Get the file for your system from the [latest release](https://github.com/multogram-software/multogram-messenger/releases/latest):

| System | File ends with |
|---|---|
| **Windows** 10, 11 | `windows-x64-setup.exe` |
| **Windows**, no installation | `windows-x64.zip` |
| **macOS**, Apple silicon | `macos-arm64.zip` |
| **macOS**, Intel | `macos-x64.zip` |
| **Linux**: Ubuntu 22.04, Debian 12 or newer | `linux-x64.tar.gz` |

On Windows, run the installer. It needs no administrator rights. On other systems, unpack the archive and start **Multogram Messenger**.

It opens in its own window through Chrome, Edge or Brave. Without them it opens as a tab in your default browser.

When a new version is out, the app tells you. See what is new, then download and install it with a button right there, or stay with the version you have. Nothing is installed by itself, and your accounts stay.

<details>
<summary><b>Windows or macOS warns about an unknown developer</b></summary>

The app has no paid signing certificate, so the first start needs a confirmation:

- **Windows:** More info → Run anyway.
- **macOS:** System Settings → Privacy & Security → Open Anyway.

You can check that a file was built here, from this source: see [Checking a download](SECURITY.md#checking-a-download).

The macOS version is built and started automatically, but we have no Mac to use it on every day. If something is off, [tell us how it works](https://github.com/multogram-software/multogram-messenger/issues).
</details>

<details>
<summary><b>Install with Python instead</b></summary>

Python 3.10 or newer:

```text
pipx install git+https://github.com/multogram-software/multogram-messenger
multogram-messenger
```

To update: `pipx upgrade multogram-messenger`.
</details>

## Add your accounts

### From .session and .json files

Drop the files, or a whole folder, onto the account list. Each account is a pair with the same name:

```text
work.session
work.json
```

The app copies the files and leaves your originals alone. A proxy written in the `.json` is filled in for you. Nothing connects until you open an account, so you can check or change its proxy first.

<details>
<summary><b>What the .json must contain</b></summary>

The client the session was created with:

```json
{
  "app_id": 12345,
  "device_model": "ThinkPad X1",
  "system_version": "Windows 11",
  "app_version": "1.0.0"
}
```

Other common spellings work too: `api_id`, `device`, `sdk`, `appVersion`. Language, time zone and `lang_pack` are used when they are there.

The API layer follows from `app_version`, so you do not need to name it. If the file names a `layer` the messenger knows, that one is used. Your own apps, and versions of Telegram older than [the ones listed](#supported-telegram-versions), connect with layer 224.
</details>

### By phone number

Choose **Sign in by phone** and enter the number, the code and your two-step verification password if you have one. You need your own `api_id` and `api_hash`: get them once at [my.telegram.org](https://my.telegram.org) → API development tools.

<p align="center">
  <img src="docs/accounts.webp" alt="Telegram account manager: a list of accounts with search, filters and online status" width="100%">
</p>

## Features

| | What you can do |
|---|---|
| **Accounts** | Keep many online, search and filter them, edit profiles and privacy settings |
| **Chats** | Private chats, groups, channels with comments, bots with buttons and inline results |
| **Messages** | Format, reply, forward, edit, pin, react, use custom emoji |
| **Media** | View, send and save photos, video, files and stickers |
| **Voice** | Record, listen before sending, dictate, read a voice message as text |
| **Video messages** | Record in four shapes, with one camera or two, watch before sending |
| **Search** | In a chat and across Telegram, with your folders and archive |
| **Look** | Dark and light themes, English and Russian |

**Not in this version:** calls, secret chats and stories. Mini apps open in the official Telegram app.

Large channels and some bots show Telegram's own ads. Telegram asks every app to show them, and we earn nothing from them.

### Voice messages as text

Press one button and read a voice message instead of listening to it. Speech is recognized on your computer, and recordings go nowhere. The first time, the app offers a language pack of about 35 MB. After that it works offline.

The recognition itself is done by [TinyASR](https://huggingface.co/TelegramMessenger/TinyASR), an open-source model published by Telegram.

<p align="center">
  <img src="docs/voice.webp" alt="A Telegram voice message converted to text, and an answer being recorded" width="100%">
</p>

### Video messages in shapes

Choose a shape, add the second camera if you have one, and record up to a minute. Swap the cameras or move the small picture while you record. You can watch it before it is sent.

<p align="center">
  <img src="docs/video-message.webp" alt="Recording a heart-shaped Telegram video message from two cameras at once" width="100%">
</p>

Shapes need Telegram Premium on the account and a recent Telegram version in it: Android 13.5.0 or Desktop 7.6.0. From other accounts the message goes out as a circle.

## Your sessions stay yours

A `.session` file is the account itself: whoever has it can read and write in your name.

- The app answers only to your computer, and only to the window it opened. Other sites cannot reach it.
- Files stay in your user folder and are not encrypted. Protect that folder as you would a password.
- Never attach session files to an issue or send them to anyone who offers help.

If an official Telegram app created your session, its `.json` holds that app's `api_id`. The messenger can open it, but [Telegram's API terms](https://core.telegram.org/api/terms) ask every app to use its own `api_id`, and Telegram may end such a session. For an account you want to keep, sign in by phone with your own `api_id`.

More on protection: [SECURITY.md](SECURITY.md).

## Supported Telegram versions

Telegram updates its API often, and each version of its apps speaks its own layer of it. The messenger knows these:

<!-- layers:start -->

| API layers | Telegram for Android | Telegram Desktop | Updated |
| --- | --- | --- | --- |
| 221–239 | 12.3.0–13.5.0 | 6.4.0–7.6.0 | 2027-01-02 |

<!-- layers:end -->

New layers arrive by themselves when they change nothing the messenger uses. If an account comes from a version the messenger does not know yet, it says so and asks. Until you agree, the account stays offline.

## FAQ

<details>
<summary><b>How do I open a Telegram .session file?</b></summary>

Give the `.session` and its `.json` the same name and drop both onto the account list. Files made by Telethon and Pyrogram work. The `.json` says which app the session belongs to: [what it must contain](#from-session-and-json-files).
</details>

<details>
<summary><b>How many Telegram accounts can I use at once?</b></summary>

The app sets no limit. Each open account keeps its own connection, so it comes down to your computer and your proxies.
</details>

<details>
<summary><b>Will my account be safe from bans?</b></summary>

Nobody can promise that. It depends on the account's history, the proxy and what you do with it. The app only avoids one common cause of lost sessions: it does not introduce itself as a different device.
</details>

<details>
<summary><b>Can I use a session here and in another program at the same time?</b></summary>

Better not. Telegram can cancel a session it sees working from two addresses at once. Close the other program first.
</details>

<details>
<summary><b>Does it open tdata?</b></summary>

No, only `.session` with `.json`.
</details>

<details>
<summary><b>Where is my data?</b></summary>

| System | Folder |
|---|---|
| Windows | `%LOCALAPPDATA%\Multogram Messenger` |
| macOS | `~/Library/Application Support/Multogram Messenger` |
| Linux | `~/.local/share/Multogram Messenger` |

To use another folder, start it with `--data FOLDER`.
</details>

<details>
<summary><b>What does the app connect to?</b></summary>

- **Telegram**, through the proxy of the account.
- **GitHub**, once a day and without a proxy, for the list of Telegram versions and news of a new release. GitHub sees your IP address, as it does when you open this page. You can turn this off in the settings. A new version of the app is downloaded from there too, when you press the button.
- **Hugging Face**, only when you download a language pack for speech to text.

Nothing else.
</details>

<details>
<summary><b>Which languages and systems does voice to text support?</b></summary>

75 languages. A TinyASR pack is about 35 MB and holds from one to six of them. Three larger packs are there too, they add Filipino and Maltese. All are downloaded from [Hugging Face](https://huggingface.co), and you can remove them in the settings. It works on 64-bit Windows, on macOS 11 and newer, and on Linux.
</details>

<details>
<summary><b>Do I need ffmpeg?</b></summary>

Only to send video in unusual formats or an audio file as a voice message. If [ffmpeg](https://ffmpeg.org) is on `PATH`, the app converts them. Everything else works without it.
</details>

<details>
<summary><b>Can I run it on a server?</b></summary>

Yes, with your own access token of 16 characters or more:

```text
multogram-messenger --no-window --host 0.0.0.0 --allow-host chat.example.com --token YOUR_TOKEN
```

Put HTTPS in front of it. Without HTTPS, the token and your chats travel in the open.
</details>

<details>
<summary><b>How is it built?</b></summary>

The page is plain JavaScript with no build step. A local Python server speaks MTProto to Telegram itself, without Telethon or Pyrogram: each account keeps the client details of its own `.json`, and the API layer follows from the app version named there. [CONTRIBUTING.md](CONTRIBUTING.md) shows where things are.
</details>

## Need more than chatting?

This messenger is a part of [Multogram](https://multogram.com/a5KWtFY), our Windows app for automating Telegram work: scheduled tasks across accounts, automatic posting to channels, an AI assistant and a visual constructor for your own scenarios. It has a free plan, and the code `GITHUB` takes 10% off the [paid ones](https://multogram.com/Lia62EH).

The messenger here is complete without it: no limits, no account to create. Working with an AI client? See the [Multogram plugin for Claude Code, Cursor and Codex](https://github.com/multogram-software/multogram-mcp).

## Contributing

Bug reports and fixes are welcome: start with [CONTRIBUTING.md](CONTRIBUTING.md). Found a vulnerability? Write to us [privately](SECURITY.md).

## License

[AGPL-3.0](LICENSE). Use it, change it and share it. If you distribute a changed version or let others use it over a network, publish its source under the same license. Third-party software is listed in [THIRD_PARTY.md](THIRD_PARTY.md).

Telegram is a trademark of its owner.
