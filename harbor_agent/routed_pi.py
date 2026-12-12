"""Harbor agent adapter for the routed harness.

Harbor 0.28.0's built-in `pi` adapter installs Pi in the task container and runs `pi --print`.
This subclass also uploads the router plugin and its policy, loads the plugin with `--extension`,
passes both provider keys (the router calls Google and OpenRouter in one session), and writes the
decision traces under the agent logs directory, which Harbor copies into the job folder.

Run: harbor run --agent harbor_agent.routed_pi:RoutedPi -m router/auto --ak version=1.8.0 ...
(PYTHONPATH must include the repository root.)
"""

from __future__ import annotations

import os
import shlex
from pathlib import Path

from harbor.agents.installed.pi import Pi
from harbor.environments.base import BaseEnvironment

REPO = Path(__file__).resolve().parent.parent
REMOTE = "/tmp/routed-harness"
EXTENSION = f"{REMOTE}/plugin/router/index.ts"
KEY_NAMES = ("GEMINI_API_KEY", "OPENROUTER_API_KEY")


def _keys() -> dict[str, str]:
    """Provider keys from the environment, else from the repository's git-ignored .env."""
    found = {k: os.environ[k] for k in KEY_NAMES if os.environ.get(k)}
    env_file = REPO / ".env"
    if len(found) < len(KEY_NAMES) and env_file.exists():
        for line in env_file.read_text().splitlines():
            name, sep, value = line.partition("=")
            if sep and name.strip() in KEY_NAMES and name.strip() not in found:
                found[name.strip()] = value.strip()
    return found


class RoutedPi(Pi):
    @staticmethod
    def name() -> str:
        return "pi"  # same session/trajectory handling as the stock adapter

    async def install(self, environment: BaseEnvironment) -> None:
        await super().install(environment)
        await environment.upload_dir(REPO / "plugin", f"{REMOTE}/plugin")
        await environment.upload_dir(REPO / "policy", f"{REMOTE}/policy")
        await self.exec_as_root(environment, command=f"chmod -R a+rX {shlex.quote(REMOTE)}")

    async def exec_as_agent(self, environment, command, env=None, cwd=None, timeout_sec=None):
        if "pi --print" in command:
            command = command.replace("pi --print", f"pi --extension {shlex.quote(EXTENSION)} --print", 1)
            env = dict(env or {})
            env.update(_keys())
            env.update(
                {
                    "ROUTER_POLICY": f"{REMOTE}/policy/policy.json",
                    "ROUTER_TRACE_DIR": f"{self.environment_logs_dir}/router",
                    "ROUTER_ENGINE": os.environ.get("ROUTER_ENGINE", "rules"),
                    "ROUTER_DISABLED": os.environ.get("ROUTER_DISABLED", "0"),
                    "ROUTER_HARBOR_RUN": "harbor 0.28.0, agent harbor_agent.routed_pi:RoutedPi",
                }
            )
        return await super().exec_as_agent(environment, command, env=env, cwd=cwd, timeout_sec=timeout_sec)
