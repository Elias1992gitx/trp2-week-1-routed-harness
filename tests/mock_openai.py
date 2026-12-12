"""Mock OpenAI-compatible chat-completions server for testing the router without free-tier quota.

Scripted agent: it fails three shell commands, writes a file, runs a passing "test", then answers.
It reports usage with cached tokens (half the prompt when the previous request used the same model),
logs each request's model to stdout, and returns HTTP 429 once for any model listed in MOCK_429_ONCE.

Usage: python3 tests/mock_openai.py 8765
"""

import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SCRIPT = [
    ("bash", {"command": "ls /does-not-exist"}),
    ("bash", {"command": "false"}),
    ("bash", {"command": "cat missing.txt"}),
    ("write", {"path": "note.txt", "content": "routed\n"}),
    ("bash", {"command": "echo '3 passed in 0.01s'"}),
    ("bash", {"command": "echo '3 passed in 0.01s'"}),
    ("bash", {"command": "echo ok"}),
    ("bash", {"command": "echo ok"}),
    ("bash", {"command": "echo ok"}),
    ("bash", {"command": "echo ok"}),
]
LAST = {"model": None}
FAIL_ONCE = set(filter(None, os.environ.get("MOCK_429_ONCE", "").split(",")))


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        model = body.get("model")
        msgs = body.get("messages", [])
        step = sum(1 for m in msgs if m.get("role") == "assistant")
        prompt_chars = sum(len(json.dumps(m)) for m in msgs) + len(json.dumps(body.get("tools", [])))
        prompt_tokens = max(1, prompt_chars // 4)
        print(json.dumps({"model": model, "step": step, "prompt_tokens": prompt_tokens, "reasoning_effort": body.get("reasoning_effort")}), flush=True)
        if model in FAIL_ONCE:
            FAIL_ONCE.discard(model)
            self.send_response(429)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"error":{"message":"429 rate limit exceeded (mock)","code":429}}')
            return
        cached = prompt_tokens // 2 if LAST["model"] == model else 0
        script = list(SCRIPT)
        if os.environ.get("MOCK_SCRIPT") == "subtask":
            script = [("delegate_subtask", {"goal": "Find where parse_config is defined and report the file and line.", "facts": "Error: KeyError 'timeout' in config loading."})] + SCRIPT[3:5]
        if model == "mock-small" and os.environ.get("MOCK_SCRIPT") == "subtask":
            script = []  # the sub-agent answers at once
        LAST["model"] = model
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def send(obj):
            self.wfile.write(b"data: " + json.dumps(obj).encode() + b"\n\n")

        base = {"id": f"mock-{step}", "object": "chat.completion.chunk", "model": model}
        if step < len(script):
            name, args = script[step]
            send({**base, "choices": [{"index": 0, "delta": {"role": "assistant", "tool_calls": [{"index": 0, "id": f"call_{step}", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]}, "finish_reason": None}]})
            finish = "tool_calls"
        else:
            send({**base, "choices": [{"index": 0, "delta": {"role": "assistant", "content": "Done." if model != "mock-small" else "Report: parse_config is defined in src/config.py line 42."}, "finish_reason": None}]})
            finish = "stop"
        send({**base, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]})
        send({**base, "choices": [], "usage": {"prompt_tokens": prompt_tokens, "completion_tokens": 20, "total_tokens": prompt_tokens + 20, "prompt_tokens_details": {"cached_tokens": cached}}})
        self.wfile.write(b"data: [DONE]\n\n")


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", int(sys.argv[1] if len(sys.argv) > 1 else 8765)), H).serve_forever()
