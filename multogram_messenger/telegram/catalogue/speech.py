"""``web_speech_*``: speech to text for the messenger. Nothing is stored and
nothing leaves the machine."""

from __future__ import annotations

from typing import Any, Dict

class SpeechHandlersMixin:
    """Passes the speech requests on."""

    async def _web_speech(self, data: Dict[str, Any], websocket) -> Dict[str, Any]:
        request_id = data.get('request_id')
        kind = data['type'].removeprefix('web_')
        speech = self._speech_requests()
        if speech is None:
            if kind == 'speech_status':
                return self._success_response(request_id, {'available': False, 'packs': []})
            return self._error_response(
                request_id, 'SPEECH_UNAVAILABLE', 'This engine has no speech module')
        answer = await speech.answer(kind, data.get('payload'), websocket)
        if 'error' in answer:
            return self._error_response(
                request_id, answer['error']['code'], answer['error']['message'])
        return self._success_response(request_id, answer['data'])
