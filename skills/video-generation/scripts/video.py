#!/usr/bin/env python3
"""Inferway video generation helper (Interactions API).

Usage: python video.py '<json args>'

Standard library only, so it runs both under a shell (desktop) and under the
mobile app's python tool, which has no node and no shell. Mirrors video.mjs:
same actions, same JSON output shape.

The mobile python tool runs a skill script as
``path=<script> args=['<json>']`` — sys.argv[1] is the JSON, exactly as below.
"""
import json
import mimetypes
import os
import sys
import time
import uuid
import urllib.error
import urllib.request

DEFAULT_BASE = "https://api.inferway.ai/v1"
MODE_ZH = {"t2v": "文生", "fl2va": "首帧/尾帧", "ref2va": "参考图"}

_IMAGE_TYPES = {
    ".png": "image/png",
    ".webp": "image/webp",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
}


def out(obj):
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def fail(msg, extra=None):
    payload = {"ok": False, "error": msg}
    if extra:
        payload["detail"] = extra
    out(payload)
    raise SystemExit(1)


def _candidate_config_paths():
    """Where this install keeps config.json, most specific first."""
    seen = []
    for path in (
        os.path.join(os.environ.get("COW_DATA_DIR") or "", "config.json"),
        os.path.expanduser("~/.cow/config.json"),
        os.path.join(os.getcwd(), "config.json"),
    ):
        if path and path not in seen:
            seen.append(path)
    return seen


def load_provider():
    """API key and base URL: environment first, then config.json.

    config.json is read for the built-in inferway_api_key fields and for the
    older custom_providers entry whose api_base mentions inferway.
    """
    key = os.environ.get("INFERWAY_API_KEY") or ""
    base = os.environ.get("INFERWAY_API_BASE") or ""
    for path in _candidate_config_paths():
        if not os.path.exists(path):
            continue
        try:
            with open(path, encoding="utf-8-sig") as f:
                cfg = json.load(f)
        except Exception:
            continue
        if not key and cfg.get("inferway_api_key"):
            key = cfg["inferway_api_key"]
        if not base and cfg.get("inferway_api_base"):
            base = cfg["inferway_api_base"]
        for prov in cfg.get("custom_providers") or []:
            if "inferway" not in (prov.get("api_base") or ""):
                continue
            if not key and prov.get("api_key"):
                key = prov["api_key"]
            if not base and prov.get("api_base"):
                base = prov["api_base"]
        if key:
            break
    if not key:
        raise RuntimeError(
            "Inferway API key not found (INFERWAY_API_KEY, or the Inferway vendor key in config.json)"
        )
    return {"key": key, "base": (base or DEFAULT_BASE).rstrip("/")}


def _request(url, data=None, headers=None, method=None):
    """One HTTP call. Returns (status, body_bytes). HTTP errors are responses too."""
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def call(prov, body, extra_headers=None):
    headers = {
        "Authorization": "Bearer " + prov["key"],
        "Content-Type": "application/json",
    }
    if extra_headers:
        headers.update(extra_headers)
    status, raw = _request(
        prov["base"] + "/interactions",
        data=json.dumps(body).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    text = raw.decode("utf-8", "replace")
    try:
        parsed = json.loads(text) if text else None
    except Exception:
        parsed = None
    return {"status": status, "json": parsed, "text": text}


def _err(r):
    """The error text of a failed call: JSON error when present, else raw body."""
    j = r.get("json")
    if isinstance(j, dict) and j.get("error"):
        return j["error"]
    return (r.get("text") or "")[:500]


def get_models(prov):
    status, raw = _request(
        prov["base"] + "/models",
        headers={"Authorization": "Bearer " + prov["key"]},
    )
    if status < 200 or status >= 300:
        raise RuntimeError(
            "GET /models failed: %s %s" % (status, raw.decode("utf-8", "replace")[:300])
        )
    parsed = json.loads(raw.decode("utf-8", "replace"))
    return parsed.get("async_interactions") or []


def summarize(m):
    cp = m.get("capability_profile") or {}
    durations = cp.get("duration_seconds") or []
    dmin = min(durations) if durations else None
    dmax = max(durations) if durations else None
    dur = "" if dmin is None else "%s-%s秒" % (dmin, dmax)
    try:
        price = float(m.get("display_price"))
    except (TypeError, ValueError):
        price = 0.0

    def clamp(seconds):
        low = dmin if dmin is not None else seconds
        high = dmax if dmax is not None else seconds
        return min(max(seconds, low), high)

    est = None
    if dmin is not None:
        est = {"5s": "%.2f" % (price * clamp(5)), "10s": "%.2f" % (price * clamp(10))}
    modes = cp.get("modes") or []
    sizes = cp.get("sizes") or []
    resolutions = ["x".join(str(x) for x in s) for s in sizes]
    modes_display = " / ".join(MODE_ZH.get(x, x) for x in modes)
    return {
        "id": m.get("product_sku_id"),
        "name": m.get("display_name"),
        "modality": m.get("modality"),
        "available": m.get("available"),
        "modes": modes,
        "modes_display": modes_display,
        "duration_seconds": {"min": dmin, "max": dmax} if durations else None,
        "resolutions": resolutions,
        "aspect_ratios": cp.get("aspect_ratios") or [],
        "price_usd_per_second": m.get("display_price"),
        "price_display": ("%s 美元/秒 · %s" % (m.get("display_price"), dur)).strip(),
        "est_cost_usd": est,
        "headline": "%s (%s) — %s 美元/秒 · %s · %s · %s" % (
            m.get("display_name"),
            m.get("product_sku_id"),
            m.get("display_price"),
            dur,
            "/".join(resolutions),
            modes_display,
        ),
        "billable_unit": m.get("billable_unit"),
        "fields": cp.get("user_fields") or [],
        "image_inputs": cp.get("image_inputs"),
    }


def _workspace_base():
    """Where relative input paths and default outputs resolve to."""
    return os.environ.get("AGENT_WORKSPACE") or os.getcwd()


def _resolve(path):
    if os.path.isabs(path):
        return path
    candidate = os.path.abspath(path)
    if os.path.exists(candidate):
        return candidate
    return os.path.join(_workspace_base(), path)


def out_dir(args):
    directory = args.get("out_dir") or os.environ.get("VIDEO_OUT_DIR") or os.path.join(
        _workspace_base(), "videos"
    )
    os.makedirs(directory, exist_ok=True)
    return directory


def upload_image(prov, file_path, purpose):
    abs_path = _resolve(file_path)
    with open(abs_path, "rb") as f:
        data = f.read()
    ext = os.path.splitext(abs_path)[1].lower()
    content_type = _IMAGE_TYPES.get(ext)
    if not content_type:
        raise RuntimeError("Only JPEG/PNG/WebP images are supported: " + file_path)
    prepared = call(prov, {
        "op": "prepare_upload",
        "content_length": len(data),
        "purpose": purpose,
        "filename": os.path.basename(abs_path),
        "content_type": content_type,
    })
    pj = prepared["json"] or {}
    if prepared["status"] != 200 or not pj.get("upload_url"):
        raise RuntimeError("prepare_upload failed: " + prepared["text"][:300])
    url = pj["upload_url"]
    if not url.startswith("http"):
        url = prov["base"].split("://")[0] + "://" + prov["base"].split("://")[1].split("/")[0] + url
    status, raw = _request(
        url,
        data=data,
        headers={"Authorization": "Bearer " + prov["key"], "Content-Type": content_type},
        method="PUT",
    )
    text = raw.decode("utf-8", "replace")
    if status < 200 or status >= 300:
        raise RuntimeError("upload PUT failed: %s %s" % (status, text[:300]))
    try:
        pj_put = json.loads(text)
    except Exception:
        pj_put = {}
    upload_id = (pj_put or {}).get("upload_id") or pj.get("upload_id")
    return {
        "upload_id": upload_id,
        "upload_url": pj.get("upload_url"),
        "purpose": purpose,
        "file": abs_path,
        "bytes": len(data),
        "content_type": content_type,
    }


def _download(url, dest):
    _, raw = _request(url)
    with open(dest, "wb") as f:
        f.write(raw)
    return len(raw)


def main():
    if len(sys.argv) < 2 or not argv_json():
        out({
            "ok": False,
            "usage": "python video.py '{\"action\":\"models|create|status|wait|download|list|cancel|upload\",\"...\":\"...\"}'",
            "actions": {
                "models": "列出可用视频模型、分辨率、时长选项和每秒价格",
                "create": "{prompt, model, duration_seconds, aspect_ratio?, width?, height?, seed?, first_frame?, last_frame?, ref_images?, idempotency_key?}",
                "status": "{interaction_id}",
                "wait": "{interaction_id, max_wait_seconds?}  轮询直到完成（默认 900 秒）",
                "download": "{interaction_id, out_dir?, filename?}",
                "list": "{limit?}",
                "cancel": "{interaction_id}",
                "upload": "{file, purpose}",
            },
        })
        return
    raw = argv_json()
    try:
        args = json.loads(raw)
    except Exception as e:
        fail("invalid JSON args: %s" % e)
    action = args.get("action")
    prov = load_provider()

    if action == "models":
        models = [summarize(m) for m in get_models(prov) if m.get("modality") == "video"]
        models.sort(key=lambda m: float(m.get("price_usd_per_second") or 0))
        out({"ok": True, "count": len(models), "models": models})
        return

    if action == "upload":
        if not args.get("file"):
            fail("file is required")
        out({"ok": True, "upload": upload_image(prov, args["file"], args.get("purpose") or "first_frame")})
        return

    if action == "create":
        prompt = args.get("prompt")
        model = args.get("model")
        duration_seconds = args.get("duration_seconds")
        if not prompt:
            fail("prompt is required")
        if not model:
            fail("model is required (run action=models to see options)")
        if duration_seconds is None:
            fail("duration_seconds is required")

        all_models = [summarize(m) for m in get_models(prov) if m.get("modality") == "video"]
        match = next((m for m in all_models if m["id"] == model), None)
        if not match:
            fail("unknown video model: " + str(model),
                 {"hint": "available: " + ", ".join(str(m["id"]) for m in all_models)})
        if not match.get("available"):
            fail("model %s is currently unavailable" % model)

        bounds = match.get("duration_seconds") or {}
        dmin, dmax = bounds.get("min"), bounds.get("max")
        try:
            seconds = int(float(duration_seconds))
        except (TypeError, ValueError):
            seconds = None
        if seconds is None or seconds < (dmin or 0) or seconds > (dmax or 10 ** 9):
            fail("duration_seconds must be an integer between %s and %s for %s" % (dmin, dmax, model))
        if args.get("aspect_ratio"):
            if not match["aspect_ratios"]:
                fail("model %s does not accept aspect_ratio; use width/height instead" % model)
            if args["aspect_ratio"] not in match["aspect_ratios"]:
                fail("aspect_ratio must be one of " + ", ".join(match["aspect_ratios"]))

        body = {
            "op": "create",
            "model": model,
            "mode": "background",
            "prompt": prompt,
            "duration_seconds": seconds,
        }
        for field in ("aspect_ratio", "size"):
            if args.get(field):
                body[field] = args[field]
        for field in ("width", "height"):
            if args.get(field):
                body[field] = int(args[field])
        if args.get("seed") is not None:
            body["seed"] = args["seed"]

        if args.get("first_frame"):
            body["first_frame"] = upload_image(prov, args["first_frame"], "first_frame")["upload_id"]
        if args.get("last_frame"):
            body["last_frame"] = upload_image(prov, args["last_frame"], "last_frame")["upload_id"]
        if isinstance(args.get("ref_images"), list):
            for index, path in enumerate(args["ref_images"], start=1):
                body["ref_image_%d" % index] = upload_image(prov, path, "ref_image")["upload_id"]

        idem = args.get("idempotency_key") or str(uuid.uuid4())
        r = call(prov, body, {"Idempotency-Key": idem})
        if r["status"] in (200, 202):
            cost = "%.4f" % (float(match.get("price_usd_per_second") or 0) * seconds)
            j = r["json"] or {}
            out({
                "ok": True,
                "interaction_id": j.get("id") or j.get("interaction_id"),
                "idempotency_key": idem,
                "model": model,
                "duration_seconds": seconds,
                "estimated_cost_usd": cost,
                "state": j.get("state"),
                "raw": j,
            })
        else:
            out({
                "ok": False,
                "status": r["status"],
                "error": _err(r),
                "raw_text": r["text"][:500],
                "body_sent": dict(body, prompt=prompt[:80] + "..."),
            })
            raise SystemExit(1)
        return

    if action == "status":
        if not args.get("interaction_id"):
            fail("interaction_id is required")
        r = call(prov, {"op": "get", "interaction_id": args["interaction_id"]})
        if r["status"] != 200:
            out({"ok": False, "status": r["status"],
                 "error": _err(r)})
            raise SystemExit(1)
        s = r["json"] or {}
        out({
            "ok": True,
            "id": s.get("id"),
            "state": s.get("state"),
            "stage": s.get("stage"),
            "queue": s.get("queue"),
            "progress": s.get("progress"),
            "failure": s.get("failure"),
            "result": s.get("result"),
            "billing": s.get("billing"),
            "request": s.get("request"),
        })
        return

    if action == "wait":
        if not args.get("interaction_id"):
            fail("interaction_id is required")
        max_wait = float(args.get("max_wait_seconds") or 900)
        started = time.time()
        last = None
        while time.time() - started < max_wait:
            r = call(prov, {"op": "get", "interaction_id": args["interaction_id"]})
            if r["status"] != 200:
                out({"ok": False, "status": r["status"],
                     "error": _err(r)})
                raise SystemExit(1)
            last = r["json"] or {}
            state = last.get("state")
            if state == "succeeded":
                out({
                    "ok": True,
                    "id": last.get("id"),
                    "state": state,
                    "result": last.get("result"),
                    "billing": last.get("billing"),
                    "elapsed_seconds": round(time.time() - started),
                })
                return
            if state in ("failed", "cancelled", "expired", "recovery_required"):
                out({"ok": False, "id": last.get("id"), "state": state,
                     "stage": last.get("stage"), "failure": last.get("failure")})
                raise SystemExit(1)
            queue = last.get("queue")
            progress = last.get("progress")
            if isinstance(queue, dict):
                print("[wait] queued: position %s, est. wait %ss" % (
                    queue.get("position", "?"), queue.get("estimated_wait_seconds", "?")),
                    file=sys.stderr, flush=True)
            elif isinstance(progress, dict):
                print("[wait] running: %ss elapsed" % progress.get("elapsed_seconds", "?"),
                      file=sys.stderr, flush=True)
            else:
                print("[wait] state=%s stage=%s" % (state, last.get("stage") or ""),
                      file=sys.stderr, flush=True)
            left = max_wait - (time.time() - started)
            if left <= 0:
                break
            time.sleep(min(15, left))
        out({
            "ok": False,
            "id": args.get("interaction_id"),
            "state": (last or {}).get("state"),
            "error": "still not finished after %ss; the task is NOT cancelled — call wait again with the same interaction_id" % int(max_wait),
        })
        raise SystemExit(2)

    if action == "download":
        if not args.get("interaction_id") and not args.get("url"):
            fail("interaction_id or url is required")
        url = args.get("url")
        interaction_id = args.get("interaction_id")
        if not url:
            r = call(prov, {"op": "get", "interaction_id": interaction_id})
            if r["status"] != 200:
                out({"ok": False, "status": r["status"],
                     "error": _err(r)})
                raise SystemExit(1)
            s = r["json"] or {}
            if s.get("state") != "succeeded":
                out({"ok": False, "error": "task not succeeded yet", "state": s.get("state")})
                raise SystemExit(1)
            url = (s.get("result") or {}).get("download_url")
            if not url:
                out({"ok": False, "error": "no download_url (still processing or result expired)"})
                raise SystemExit(1)
        if not url.lower().startswith("https://"):
            fail("refusing non-https download url")
        directory = out_dir(args)
        name = args.get("filename") or "%s-%d.mp4" % (interaction_id or "video", int(time.time() * 1000))
        dest = os.path.join(directory, name)
        try:
            size = _download(url, dest)
        except urllib.error.HTTPError as e:
            fail("download failed: HTTP %s" % e.code)
        out({"ok": True, "file": dest, "bytes": size, "interaction_id": interaction_id})
        return

    if action == "list":
        r = call(prov, {"op": "list", "limit": args.get("limit") or 10})
        if r["status"] != 200:
            out({"ok": False, "status": r["status"],
                 "error": _err(r)})
            raise SystemExit(1)
        payload = {"ok": True}
        payload.update(r["json"] or {})
        out(payload)
        return

    if action == "cancel":
        if not args.get("interaction_id"):
            fail("interaction_id is required")
        r = call(prov, {"op": "cancel", "interaction_id": args["interaction_id"]})
        if r["status"] not in (200, 202):
            out({"ok": False, "status": r["status"],
                 "error": _err(r)})
            raise SystemExit(1)
        payload = {"ok": True}
        payload.update(r["json"] or {})
        out(payload)
        return

    fail("unknown action: " + str(action))


def argv_json():
    return sys.argv[1] if len(sys.argv) > 1 else None


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:  # same shape as the mjs helper
        fail(str(exc))
