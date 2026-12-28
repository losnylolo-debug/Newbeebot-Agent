"""Settings console for the built-in remote access (core/remote_access.py).

GET  /api/remote-access — tunnel status plus the Tailscale address hint
POST /api/remote-access — {"enabled": true|false} switches the quick tunnel
"""

import json

import web

from channel.web.core._common import _require_auth


class RemoteAccessHandler:
    def GET(self):
        _require_auth()
        web.header("Content-Type", "application/json; charset=utf-8")
        from channel.web.core import remote_access
        return json.dumps(remote_access.state())

    def POST(self):
        _require_auth()
        web.header("Content-Type", "application/json; charset=utf-8")
        try:
            data = json.loads(web.data() or b"{}")
        except ValueError:
            data = {}
        data = data if isinstance(data, dict) else {}
        enabled = bool(data.get("enabled"))
        from channel.web.core import remote_access
        return json.dumps(remote_access.set_enabled(enabled))