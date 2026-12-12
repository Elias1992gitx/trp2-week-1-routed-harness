"""Harbor adapter for the pinned configurations A and B.

Harbor 0.28.0's built-in `pi` adapter passes only the provider keys that its LiteLLM-based model
resolution finds; for `google/...` and `openrouter/...` models it passed none, and Pi exited with
"No API key found for google". This subclass changes nothing else: it adds GEMINI_API_KEY and
OPENROUTER_API_KEY to the `pi --print` command's environment. No plugin, no extension.

Run: harbor run --agent harbor_agent.pinned_pi:PinnedPi -m google/gemini-4-hydrogen --ak version=1.8.0 ...
"""

from __future__ import annotations

from harbor.agents.installed.pi import Pi

from harbor_agent.routed_pi import _keys


class PinnedPi(Pi):
    @staticmethod
    def name() -> str:
        return "pi"

    async def exec_as_agent(self, environment, command, env=None, cwd=None, timeout_sec=None):
        if "pi --print" in command:
            env = dict(env or {})
            env.update(_keys())
        return await super().exec_as_agent(environment, command, env=env, cwd=cwd, timeout_sec=timeout_sec)
