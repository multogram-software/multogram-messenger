/**
 * Messenger - Comment Button
 *
 * The bar at the foot of a channel post that opens its comment thread —
 * Telegram's "Leave a comment" / "12 comments" row. A pure view: it is
 * drawn from the post's `replies` block
 * and patched in place when the counters change. Opening the thread is
 * the job of the delegated click handler that owns the message list.
 *
 * Anatomy:
 *
 *   <div class="comment-button" role="button" tabindex="0"
 *        data-post-id="42" data-count="3">
 *     <span class="comment-button-lead">      comments icon | recent commenters
 *     <span class="comment-button-label">     "Leave a comment" | "3 comments"
 *     <span class="comment-button-unread">    unread mark
 *     <span class="comment-button-open">      chevron
 *   </div>
 *
 * The button only exists for posts whose `replies.comments` is set — a
 * broadcast post with a linked discussion group. Whether the account can
 * actually comment is decided when the thread opens (`get_discussion`),
 * because Telegram's answer depends on the discussion group, not the post.
 */
const CommentButton = (function () {
  const ICON_COMMENTS =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M15.5 9.5c0-3.59-3.13-6.5-7-6.5S1.5 5.91 1.5 9.5c0 1.6.62 3.06 1.65 4.2L2.5 17l3.5-1.36c.8.24 1.64.36 2.5.36"/>' +
    '<path d="M22.5 15.25c0-2.9-2.69-5.25-6-5.25s-6 2.35-6 5.25 2.69 5.25 6 5.25c.7 0 1.37-.1 2-.3L21.5 21.5l-.55-2.85c.97-.93 1.55-2.13 1.55-3.4z"/>' +
    '</svg>';

  const ICON_OPEN =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M9 5.5 15.5 12 9 18.5"/>' +
    '</svg>';

  const REPLIERS_LIMIT =
    (typeof CONSTANTS !== 'undefined' && CONSTANTS.COMMENTS && CONSTANTS.COMMENTS.RECENT_REPLIERS_LIMIT) || 3;

  /**
   * Whether `message` carries a comment thread the button can open.
   * Optimistic (pending / failed) posts have no server id yet, so they
   * never get one.
   */
  function isAvailable(message) {
    if (!message || message.pending || message.failed) return false;
    const replies = message.replies;
    if (!replies || replies.comments !== true) return false;
    const id = Number(message.id);
    return Number.isFinite(id) && id > 0;
  }

  function countOf(replies) {
    const count = Number(replies && replies.count);
    return Number.isFinite(count) && count > 0 ? count : 0;
  }

  /**
   * Telegram marks a thread unread only when it knows both ends: the
   * newest comment and the newest one this account has read. An account
   * that never opened the thread has no read mark and gets no dot.
   */
  function hasUnread(replies) {
    if (!replies) return false;
    const newest = Number(replies.max_id);
    const read = Number(replies.read_max_id);
    return Number.isFinite(newest) && Number.isFinite(read) && newest > read;
  }

  /**
   * "Leave a comment" for an empty thread, "N comments" otherwise, with
   * the number formatted for the active locale.
   */
  function labelFor(count) {
    if (typeof I18n === 'undefined') return count ? String(count) : '';
    if (!count) return I18n.t('comments.leave_comment');
    return I18n.t(I18n.pluralKey(count, 'comments.count'), { count: I18n.formatNumber(count) });
  }

  function create(message) {
    const element = document.createElement('div');
    element.className = 'comment-button';
    element.setAttribute('role', 'button');
    element.tabIndex = 0;
    element.dataset.postId = String(message.id);

    const lead = document.createElement('span');
    lead.className = 'comment-button-lead';

    const label = document.createElement('span');
    label.className = 'comment-button-label';
    label.dir = 'auto';

    const unread = document.createElement('span');
    unread.className = 'comment-button-unread';
    unread.setAttribute('aria-hidden', 'true');

    const open = document.createElement('span');
    open.className = 'comment-button-open';
    open.innerHTML = ICON_OPEN;

    element.append(lead, label, unread, open);
    patch(element, message);
    return element;
  }

  /**
   * Bring an existing button in line with `message.replies`. Only the
   * parts that changed are touched, so the avatar row does not flicker
   * when a counter refresh brings the same commenters back.
   */
  function patch(element, message) {
    if (!element || !message) return;
    const replies = message.replies || {};
    const count = countOf(replies);
    const unread = hasUnread(replies);

    element.dataset.count = String(count);
    element.classList.toggle('has-comments', count > 0);
    element.classList.toggle('has-unread', unread);

    const label = element.querySelector('.comment-button-label');
    const text = labelFor(count);
    if (label && label.textContent !== text) label.textContent = text;

    const lead = element.querySelector('.comment-button-lead');
    if (lead) renderLead(lead, replies, count);

    const accessible = unread && typeof I18n !== 'undefined'
      ? `${text}, ${I18n.t('comments.unread')}`
      : text;
    element.setAttribute('aria-label', accessible);
  }

  /**
   * The lead slot: the stacked avatars of the most recent commenters when
   * the thread has any, the comments glyph otherwise. Avatars are built
   * from the commenters' names (photos are not part of the counters
   * Telegram returns), through the shared avatar palette.
   */
  function renderLead(host, replies, count) {
    const repliers = count > 0 && Array.isArray(replies.recent_repliers)
      ? replies.recent_repliers.filter((r) => r && r.id != null).slice(0, REPLIERS_LIMIT)
      : [];
    const key = repliers.length
      ? repliers.map((r) => `${r.id}:${r.name || ''}`).join('|')
      : 'icon';
    if (host.dataset.key === key) return;
    host.dataset.key = key;
    host.textContent = '';

    if (!repliers.length) {
      host.className = 'comment-button-lead is-icon';
      host.innerHTML = ICON_COMMENTS;
      return;
    }

    host.className = 'comment-button-lead is-avatars';
    repliers.forEach((replier) => host.appendChild(createAvatar(replier)));
  }

  function createAvatar(replier) {
    const name = replier.name || replier.username || '';
    const avatar = document.createElement('span');
    avatar.className = 'comment-button-avatar avatar-initial';
    const hasGenerator = typeof AvatarGenerator !== 'undefined';
    avatar.dataset.color = String(hasGenerator ? AvatarGenerator.getColorIndexFromId(replier.id) : 0);
    const initials = document.createElement('span');
    initials.textContent = hasGenerator ? AvatarGenerator.getInitials(name) : (name.charAt(0) || '?');
    avatar.appendChild(initials);
    if (name) avatar.title = name;
    return avatar;
  }

  /**
   * Re-label every button under `root` — the label is a plural form of
   * the active language, which a plain `data-i18n` key cannot follow.
   */
  function relabel(root) {
    const scope = root || document;
    scope.querySelectorAll('.comment-button').forEach((element) => {
      const count = Number(element.dataset.count) || 0;
      const label = element.querySelector('.comment-button-label');
      const text = labelFor(count);
      if (label) label.textContent = text;
      const unread = element.classList.contains('has-unread') && typeof I18n !== 'undefined';
      element.setAttribute('aria-label', unread ? `${text}, ${I18n.t('comments.unread')}` : text);
    });
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('languageChanged', () => relabel(document));
  }

  return {
    isAvailable,
    hasUnread,
    labelFor,
    create,
    patch,
    relabel,
  };
})();
