/**
 * Messenger - Message Links
 *
 * Builds the `t.me` links Telegram itself hands out, from data the client
 * already holds (no round-trip, so a copy stays inside the user's click):
 *
 *   - public channel / supergroup post     https://t.me/<username>/<id>
 *   - private channel / supergroup post    https://t.me/c/<id>/<msg>   (members only)
 *   - comment under a channel post         …/<post>?comment=<comment>
 *   - public chat, channel, user or bot    https://t.me/<username>
 *
 * Telegram has no links to messages of private chats and basic groups;
 * those answer `null`, and callers hide the action.
 */
const MessageLinks = (function () {
  const BASE = 'https://t.me/';

  /**
   * Kind of chat a dialog / entity descriptor names: dialogs say
   * `supergroup` / `channel`, entity info says `channel` + `megagroup`.
   */
  function kindOf(peer) {
    if (!peer) return '';
    if (peer.megagroup === true) return 'supergroup';
    return peer.type || peer.dialog_type || peer.peer_type || '';
  }

  function usernameOf(peer) {
    const raw = peer && typeof peer.username === 'string' ? peer.username.trim() : '';
    return raw.replace(/^@/, '');
  }

  /** Bare positive channel id (dialog ids may carry the bot-API -100 form). */
  function channelIdOf(peer) {
    const raw = String(peer && peer.id != null ? peer.id : '');
    const bare = raw.startsWith('-100') ? raw.slice(4) : raw.replace(/^-/, '');
    return /^\d+$/.test(bare) ? bare : '';
  }

  function isServerId(id) {
    return /^\d+$/.test(String(id == null ? '' : id)) && Number(id) > 0;
  }

  /** Path prefix of a channel / supergroup: `<username>` or `c/<id>`. */
  function chatPath(peer) {
    const kind = kindOf(peer);
    if (kind !== 'channel' && kind !== 'supergroup') return '';
    const username = usernameOf(peer);
    if (username) return username;
    const id = channelIdOf(peer);
    return id ? `c/${id}` : '';
  }

  /**
   * Link to a message of a channel or supergroup.
   *
   * @param {object} peer - Dialog / entity descriptor (`id`, `type`, `username`).
   * @param {number|string} messageId
   * @returns {string|null}
   */
  function forMessage(peer, messageId) {
    if (!isServerId(messageId)) return null;
    const path = chatPath(peer);
    return path ? `${BASE}${path}/${messageId}` : null;
  }

  /**
   * Link to a comment: the channel post it answers, opened at the comment.
   *
   * @param {object} channel - The broadcast channel descriptor.
   * @param {number|string} postId - The post in the channel.
   * @param {number|string} commentId - The comment, a message of the discussion group.
   * @returns {string|null}
   */
  function forComment(channel, postId, commentId) {
    const post = forMessage(channel, postId);
    return post && isServerId(commentId) ? `${post}?comment=${commentId}` : null;
  }

  /**
   * Public link to a chat, channel, user or bot — only those with a
   * username have one.
   */
  function forPeer(peer) {
    const username = usernameOf(peer);
    return username ? `${BASE}${username}` : null;
  }

  return {
    forMessage,
    forComment,
    forPeer,
    usernameOf,
  };
})();
