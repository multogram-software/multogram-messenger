/**
 * Location Picker
 *
 * Asks the user for a location to send — the answer to a bot's
 * "share location" keyboard button. The coordinates are typed in (or
 * pasted as "lat, lon"), or taken from the device on an explicit click.
 *
 * The device position is never read on its own: the account usually
 * presents itself through a proxy elsewhere, and the machine's real
 * position would contradict it — so it stays one deliberate click away.
 *
 * Usage:
 *   const location = await LocationPicker.pick();
 *   // → { latitude, longitude, accuracy } | null
 */
const LocationPicker = (function () {
  function tr(key, params) {
    return typeof I18n !== 'undefined' ? I18n.t(key, params || {}) : key;
  }

  function field(labelKey, placeholder) {
    const wrap = document.createElement('label');
    wrap.className = 'location-picker-field';
    const label = document.createElement('span');
    label.className = 'location-picker-label';
    label.textContent = tr(labelKey);
    const input = document.createElement('input');
    input.className = 'dialog-input';
    input.type = 'text';
    input.inputMode = 'decimal';
    input.placeholder = placeholder;
    input.autocomplete = 'off';
    wrap.append(label, input);
    return { wrap, input };
  }

  function parseCoordinate(value, limit) {
    const number = Number(String(value || '').trim().replace(',', '.'));
    if (!Number.isFinite(number) || Math.abs(number) > limit) return null;
    return number;
  }

  /**
   * `"48.85, 2.29"` (as maps copy it) spread over both fields.
   */
  function splitPair(text) {
    const match = String(text || '').match(/^\s*(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)\s*$/);
    return match ? [match[1], match[2]] : null;
  }

  function pick() {
    const body = document.createElement('div');
    body.className = 'location-picker';

    const hint = document.createElement('div');
    hint.className = 'dialog-card-message';
    hint.textContent = tr('bots.location_hint');
    body.appendChild(hint);

    const latitude = field('bots.latitude', '48.8584');
    const longitude = field('bots.longitude', '2.2945');
    const row = document.createElement('div');
    row.className = 'location-picker-row';
    row.append(latitude.wrap, longitude.wrap);
    body.appendChild(row);

    latitude.input.addEventListener('paste', (event) => {
      const pair = splitPair(event.clipboardData && event.clipboardData.getData('text'));
      if (!pair) return;
      event.preventDefault();
      latitude.input.value = pair[0];
      longitude.input.value = pair[1];
    });

    const error = document.createElement('div');
    error.className = 'location-picker-error';
    error.hidden = true;
    body.appendChild(error);

    let accuracy = 0;
    const device = document.createElement('button');
    device.type = 'button';
    device.className = 'location-picker-device';
    device.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg><span></span>';
    device.lastChild.textContent = tr('bots.location_use_device');
    device.hidden = !(navigator.geolocation && navigator.geolocation.getCurrentPosition);
    device.addEventListener('click', () => {
      device.disabled = true;
      error.hidden = true;
      navigator.geolocation.getCurrentPosition(
        (position) => {
          device.disabled = false;
          latitude.input.value = position.coords.latitude.toFixed(6);
          longitude.input.value = position.coords.longitude.toFixed(6);
          accuracy = Math.round(position.coords.accuracy || 0);
        },
        () => {
          device.disabled = false;
          error.textContent = tr('bots.location_device_failed');
          error.hidden = false;
        },
        { enableHighAccuracy: false, timeout: 15000, maximumAge: 60000 }
      );
    });
    body.appendChild(device);

    let picked = null;
    return Dialog.show({
      title: tr('bots.location_title'),
      bodyElement: body,
      buttons: [
        { id: 'cancel', label: tr('modals.cancel'), variant: 'secondary', confirmed: false },
        {
          id: 'send',
          label: tr('bots.location_send'),
          variant: 'primary',
          confirmed: true,
          onClick: () => {
            const lat = parseCoordinate(latitude.input.value, 90);
            const lon = parseCoordinate(longitude.input.value, 180);
            if (lat === null || lon === null) {
              error.textContent = tr('bots.location_invalid');
              error.hidden = false;
              return false;
            }
            picked = { latitude: lat, longitude: lon, accuracy };
            return true;
          },
        },
      ],
    }).then((result) => (result && result.confirmed ? picked : null));
  }

  return { pick };
})();

if (typeof window !== 'undefined') {
  window.LocationPicker = LocationPicker;
}
