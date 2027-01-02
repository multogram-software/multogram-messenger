# Changelog

## Unreleased

- Updates from the window: see what a new version brings, download it with one button and install it with another. The messenger closes for a few seconds and opens again in the same window.
- Nothing is installed by itself, and you can go on using the version you have.
- A new version is installed only if it is signed by the authors of the messenger.
- The settings tell your version and have a button to look for a newer one.

## 1.1.0

- Video messages: record one right in the chat, watch it, then send. A circle, a heart, a hexagon or a rounded square. Shapes need Telegram Premium.
- Two cameras at once: both are in the same video message, and you can swap them or move the small one while recording.
- Video messages of other people are shown in the shape and with the cameras they were sent with.
- Speech to text now uses TinyASR, the small open-source model published by Telegram. A language pack is about 35 MB instead of 500 MB and answers in seconds.
- 75 languages instead of 50. The packs you already have keep working.
- Fixed: the applications for Windows, macOS and Linux did not learn about new releases and new versions of Telegram. Version 1.0.2 will not tell you about this one.

## 1.0.2

- Your own messages stand on the right and everyone else's on the left, as in Telegram: in chats, groups and comments.
- On a wide window the conversation keeps to a column in the middle, in line with the message field.
- Quotes, forwards, links and files are easier to read in your own messages, in the light theme too.
- What you post in your own channel looks like a post of the channel.
- A short conversation starts at the message field, not at the top of the window.

## 1.0.1

The first public release.

- Several Telegram accounts in one window, each with its own proxy.
- A proxy named in the `.json` is filled in for you.
- Accounts from `.session` + `.json` files (Telethon, Pyrogram), one by one or many at once by drag and drop.
- Sign-in by phone number with your own `api_id`, two-step verification included.
- Chats, groups, channels and bots: text with formatting, photos, video, files, replies, reactions, comments, folders and search.
- Voice messages: record, listen before sending, send.
- Speech to text on your own computer: dictate a message, or read a voice message instead of listening. 50 languages, nothing is sent anywhere.
- Keeps up with new versions of Telegram by itself, and asks before opening an account whose version it does not know yet.
- Tells you when a new release of the messenger is out.
- English and Russian, light and dark.
- An installer for Windows, applications for macOS and Linux, and a Python package.
