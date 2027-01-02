/**
 * Messenger - Video Effects
 *
 * Whether the account in use can give a video message a shape and a second
 * camera as they are. Telegram takes them from clients of a recent enough
 * layer and, like its own apps, offers them with Premium.
 *
 *   const { allowed, reason } = await VideoEffects.check();
 *   VideoEffects.known();     // the last answer for this account, or null
 *
 * `reason`: '' | 'premium' | 'client'. Without the effects a message still
 * goes out: as an ordinary circle, with what was chosen made into its picture.
 */
const VideoEffects = (function () {
  'use strict';

  const { EFFECTS_LAYER } = CONSTANTS.VIDEO_MESSAGE;

  // Session → a promise of the layer its account signed in with.
  const layers = new Map();
  const answers = new Map();

  const account = () => (typeof AccountsComponent !== 'undefined' && AccountsComponent.getCurrentAccount
    ? AccountsComponent.getCurrentAccount()
    : null);

  function layerOf({ id, session_id: session }) {
    if (!layers.has(session)) {
      layers.set(session, WebSocketManager.getAccountInfo({ id, session_id: session })
        .then(({ profile }) => Number(profile.device.layer) || 0)
        .catch((error) => {
          // Asked again the next time.
          layers.delete(session);
          console.warn('The layer of the account is not known:', error);
          return 0;
        }));
    }
    return layers.get(session);
  }

  function known() {
    const current = account();
    return (current && answers.get(current.session_id)) || null;
  }

  async function check() {
    const current = account();
    if (!current || !current.session_id) return { allowed: false, reason: 'client' };
    const layer = await layerOf(current);
    const reason = layer < EFFECTS_LAYER ? 'client' : current.is_premium ? '' : 'premium';
    const answer = { allowed: !reason, reason };
    answers.set(current.session_id, answer);
    return answer;
  }

  return { check, known };
})();

if (typeof window !== 'undefined') {
  window.VideoEffects = VideoEffects;
}
