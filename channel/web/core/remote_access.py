"""Built-in remote access for the web console.

Two ways other devices reach this machine, managed here so the owner does not
have to wire either one by hand:

- a quick tunnel: ``cloudflared tunnel --url http://127.0.0.1:<port>`` gives a
  random ``https://<name>.trycloudflare.com`` address that reaches this server
  from anywhere, with no account and no port forwarding. The tunnel process is
  started, watched and stopped here; when its address shows up it is saved as
  ``web_public_url`` (only when that is empty or was filled by the tunnel
  before), so share links and pairing codes carry it.
- Tailscale: when it is running, this machine already has a stable ``100.x``
  address other paired devices can open directly. It is reported, never started
  or configured — installing Tailscale is the owner's choice.

The tunnel binary is looked up as ``web_tunnel_bin`` from the config, then
``cloudflared`` on PATH, which covers the copy shipped with the desktop app
(resources/bin). Detection of Tailscale is best effort and never breaks the
console when it fails.
"""

import ipaddress
import os
import re
import shutil
import socket
import subprocess
import sys
import threading

from common.log import logger
from config import conf

# The quick tunnel address, printed on a line of its own in cloudflared's log.
_TUNNEL_URL_RE = re.compile(r"https://[a-z0-9\-]+\.trycloudflare\.com")
# Backoff between restarts when the tunnel keeps dying. Quick tunnels are
# rate limited per IP (a 429 after dense attempts), so early retries are
# spaced out — hammering makes the limit worse.
_RETRY_DELAYS = (15, 30, 60, 120, 300, 300)

_lock = threading.Lock()
_state = {
    "enabled": False,
    "running": False,
    "url": "",
    "last_error": "",
    "binary": "",
}
_proc = None
_thread = None
_stop = threading.Event()


def _binary() -> str:
    """Path of the cloudflared binary to run, or '' when there is none."""
    configured = str(conf().get("web_tunnel_bin") or "").strip()
    if configured and os.path.isfile(configured):
        return configured
    return shutil.which("cloudflared") or ""


def state() -> dict:
    """What the console shows: tunnel switch and status, Tailscale hint."""
    return {
        "status": "success",
        "tunnel": {
            "enabled": bool(_state["enabled"]),
            "running": bool(_state["running"]),
            "url": _state["url"],
            "last_error": _state["last_error"],
            "binary": _state["binary"],
            "auto_url": bool(conf().get("web_tunnel_auto_url", True)),
        },
        "tailscale_url": tailscale_url(),
    }


def tailscale_url() -> str:
    """This machine's Tailscale address as a console URL, or '' when Tailscale
    is not running. A 100.x address on any interface counts, which is what
    Tailscale hands out; the check is deliberately cheap."""
    from channel.web.api.integrations import _listen
    port = _listen.get("port") or int(conf().get("web_port") or 9899)
    try:
        for ip in _all_ipv4():
            if _is_tailscale_ip(ip):
                return f"http://{ip}:{port}"
    except Exception as e:
        logger.debug(f"[RemoteAccess] Tailscale detection failed: {e}")
    return ""


def _all_ipv4():
    """Every IPv4 we can see, virtual interfaces included — the LAN listing in
    integrations.py drops exactly the virtual ones we care about here."""
    out = set()
    try:
        for item in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            out.add(item[4][0])
    except OSError:
        pass
    if sys.platform != "win32":
        try:
            import fcntl
            import struct
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                for _, name in socket.if_nameindex():
                    try:
                        res = fcntl.ioctl(s.fileno(), 0x8913, struct.pack("256s", name.encode()[:15]))
                        out.add(socket.inet_ntoa(res[20:24]))
                    except OSError:
                        continue
        except Exception:
            pass
    else:
        try:
            text = subprocess.run(["ipconfig"], capture_output=True, text=True, timeout=10).stdout
            out.update(re.findall(r"\b100\.\d{1,3}\.\d{1,3}\.\d{1,3}\b", text))
        except Exception:
            pass
    return list(out)


def _is_tailscale_ip(ip: str) -> bool:
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return addr.version == 4 and addr in ipaddress.ip_network("100.64.0.0/10")


def set_enabled(enabled: bool) -> dict:
    """Turn the quick tunnel on or off; the setting is saved to config.json."""
    from channel.web.api.integrations import save_config_values
    enabled = bool(enabled)
    save_config_values({"web_tunnel_enabled": enabled})
    _state["enabled"] = enabled
    if enabled:
        start()
    else:
        stop()
    return state()


def start() -> None:
    """Start the tunnel watcher if it should run (config says so, a binary
    exists). Safe to call repeatedly; the loop itself never duplicates."""
    global _thread, _stop
    if not conf().get("web_tunnel_enabled"):
        return
    if not _binary():
        _state["running"] = False
        _state["last_error"] = "cloudflared not found"
        return
    with _lock:
        if _thread and _thread.is_alive():
            return
        _stop.clear()
        _thread = threading.Thread(target=_watch, name="remote-tunnel", daemon=True)
        _thread.start()


def stop() -> None:
    global _proc
    _stop.set()
    with _lock:
        proc = _proc
        _proc = None
        _state["running"] = False
        if proc and proc.poll() is None:
            try:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
            except Exception:
                pass


def _watch() -> None:
    """Keep one tunnel running: start, watch its log for the address, restart
    with backoff when it dies, until stop()."""
    global _proc
    from channel.web.api.integrations import _listen, save_config_values
    tries = 0
    while not _stop.is_set():
        binary = _binary()
        _state["binary"] = binary or ""
        if not binary:
            _state["running"] = False
            _state["last_error"] = "cloudflared not found"
            if _stop.wait(30):
                return
            continue
        port = _listen.get("port") or int(conf().get("web_port") or 9899)
        cmd = [binary, "tunnel", "--url", f"http://127.0.0.1:{port}", "--no-autoupdate"]
        try:
            # stdin gets a pipe: run headless, cloudflared would otherwise
            # complain "Input redirection is not supported" on first use.
            proc = subprocess.Popen(
                cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True, encoding="utf-8", errors="replace",
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except OSError as e:
            _state["running"] = False
            _state["last_error"] = str(e)
            if _stop.wait(_retry_delay(tries)):
                return
            tries += 1
            continue
        with _lock:
            _proc = proc
        _state["running"] = True
        _state["last_error"] = ""
        url = ""
        # Read until the process ends; the address appears within a few seconds.
        try:
            for line in proc.stdout:
                if _stop.is_set():
                    break
                m = _TUNNEL_URL_RE.search(line)
                if m and not url:
                    url = m.group(0)
                    _state["url"] = url
                    _publish_public_url(url)
                logger.debug(f"[RemoteAccess] cloudflared: {line.rstrip()}")
        except Exception:
            pass
        code = proc.wait()
        with _lock:
            if _proc is proc:
                _proc = None
        _state["running"] = False
        if _stop.is_set():
            return
        if code not in (0, None):
            _state["last_error"] = f"cloudflared exited with code {code}"
            tries += 1
            if _stop.wait(_retry_delay(tries)):
                return


def _retry_delay(tries: int) -> int:
    return _RETRY_DELAYS[min(tries, len(_RETRY_DELAYS) - 1)]


def _publish_public_url(url: str) -> None:
    """Save the tunnel address as web_public_url when the owner has not set one
    of their own; the tunnel's own previous address may be replaced."""
    from channel.web.api.integrations import save_config_values
    current = str(conf().get("web_public_url") or "").strip().rstrip("/")
    if current and ".trycloudflare.com" not in current:
        return  # An address the owner chose; leave it alone.
    if not conf().get("web_tunnel_auto_url", True):
        return
    save_config_values({"web_public_url": url})
    logger.info(f"[RemoteAccess] Tunnel address {url} saved as web_public_url")


def on_listen(host: str, port: int, scheme: str) -> None:
    """Hook for the server: (re)start the tunnel when it should run, so a bind
    change does not leave it pointing at an old port."""
    if not conf().get("web_tunnel_enabled"):
        return
    with _lock:
        proc = _proc
    if proc and proc.poll() is None:
        # Running: point it at the current port by restarting.
        stop()
    start()


def startup() -> None:
    """Call once when the server binds: bring the tunnel up when the config
    says it should run, so the owner does not have to touch anything."""
    _state["enabled"] = bool(conf().get("web_tunnel_enabled"))
    if _state["enabled"]:
        start()