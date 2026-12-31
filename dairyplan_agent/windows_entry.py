"""Оконный запуск и совместимый командный режим DairyPlanAgent.exe."""

import os
import sys


def launch_mode(args):
    if not args:
        return "window"
    return "tray" if args == ["--tray"] else "command"


def main():
    args = sys.argv[1:]
    mode = launch_mode(args)
    if mode == "command":
        if os.name == "nt":
            from dairyplan_agent.windows_shell import command_streams

            command_streams()
        from dairyplan_agent.__main__ import main as agent_main

        return agent_main(args)
    from dairyplan_agent.windows_app import run

    return run(hidden=mode == "tray")


if __name__ == "__main__":
    sys.exit(main())
