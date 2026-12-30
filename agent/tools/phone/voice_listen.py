import json
from typing import Any, Dict

from agent.tools.base_tool import ToolResult
from agent.tools.phone.base import PhoneTool

ERRORS = {
    "no_speech_engine": "This phone has no speech recognition engine installed.",
    "permission_denied": "Microphone access is needed to listen; ask the user to allow it.",
    "no_match": "Nothing was understood; ask the user to speak a little closer or repeat.",
    "timeout": "Nothing was heard in time; listen once more or ask the user to type.",
    "busy": "Another listening pass is running; try once more in a moment.",
    "network_error": "The speech engine could not reach its service; ask the user to type instead.",
    "network_timeout": "The speech engine timed out; ask the user to type instead.",
}


class VoiceListen(PhoneTool):
    name: str = "voice_listen"
    description: str = (
        "Listen through the phone's own on-device speech recognition and return what the user "
        "said, as one short pass. Use it when the user prefers speaking to typing, or dictates a "
        "long message. It listens once: call it again for another pass. It never reads anything "
        "on screen and sends nothing anywhere by itself."
    )
    params: dict = {
        "type": "object",
        "properties": {
            "language": {"type": "string", "description": "BCP-47 tag of what to listen for, e.g. \"zh-CN\" or \"en-US\". Default zh-CN."},
        },
    }
    platforms = ("android",)
    timeout: float = 30.0

    def execute(self, args: Dict[str, Any]) -> ToolResult:
        language = str(args.get("language") or "zh-CN")[:16]
        try:
            from java import jclass  # only present when embedded in the Android app
            control = jclass("ai.cowagent.app.SpeechCapture")
        except Exception:
            return ToolResult.fail("Error: This phone cannot do that.")
        raw = str(control.listenBlocking(language, 15_000))
        try:
            answer = json.loads(raw)
        except ValueError:
            return ToolResult.fail("Error: Listening failed.")
        code = answer.get("error")
        if code:
            return ToolResult.fail(f"Error: {ERRORS.get(code) or answer.get('message') or code}")
        text = str(answer.get("text") or "").strip()
        if not text:
            return ToolResult.fail("Error: Nothing was heard; listen once more or ask the user to type.")
        return ToolResult.success({"text": text})