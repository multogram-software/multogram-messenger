/**
 * Messenger - Recorded Message
 *
 * A voice or a video message recorded here, between the recorder and
 * Telegram: what its bubble shows until it is sent, and what the server is
 * told about its file. The chat and the comments send theirs through this.
 *
 *   RecordedMessage.item(recording, id);     // `content` item of a pending message
 *   await RecordedMessage.deliver(recording, (content) => request);
 *   RecordedMessage.failedKey(recording);    // the title of its error
 *
 * `recording` comes from `VoiceComposer`: `{ kind: 'voice' | 'video', ... }`.
 */
const RecordedMessage = (function () {
  'use strict';

  const KINDS = {
    voice: {
      type: 'voice',
      file: 'voice.ogg',
      failed: 'voice.send_failed',
      details: ({ waveform }) => ({ waveform_hex: waveform }),
      content: ({ waveform }, file) => ({ voices: [{ file, waveform }] }),
    },
    video: {
      type: 'video_note',
      file: 'video.mp4',
      failed: 'video_message.send_failed',
      details: ({ picture, events }) => ({ preview_url: picture, display_events: events }),
      // With its events, even none, the file is sent as it is.
      content: ({ events }, file) => ({ video_notes: [{ file, display_events: events }] }),
    },
  };

  const kindOf = (recording) => KINDS[recording.kind];

  function item(recording, id) {
    const kind = kindOf(recording);
    return {
      media_type: kind.type,
      media_details: {
        id,
        pending: true,
        recorded: true,
        duration: Math.round(recording.seconds),
        ...kind.details(recording),
      },
    };
  }

  async function deliver(recording, request) {
    const kind = kindOf(recording);
    let path = null;
    try {
      path = await LocalFiles.saveTemporary(recording.blob, kind.file);
      if (!path) throw new Error('The recording could not be saved');
      return await request(kind.content(recording, path));
    } finally {
      if (path) LocalFiles.removeTemporary(path);
    }
  }

  return { item, deliver, failedKey: (recording) => kindOf(recording).failed };
})();

if (typeof window !== 'undefined') {
  window.RecordedMessage = RecordedMessage;
}
