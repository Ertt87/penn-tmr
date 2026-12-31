"""Консольная точка входа агента и штатной проверки экспортов."""

import signal
import sys

from dairyplan_agent.__main__ import main
from dairyplan_agent.preflight import main as preflight


if __name__ == '__main__':
    for output in (sys.stdout, sys.stderr):
        output.reconfigure(encoding='utf-8', errors='replace')
    signal.signal(signal.SIGBREAK, signal.default_int_handler)
    if sys.argv[1:2] == ['preflight']:
        sys.exit(preflight(sys.argv[2:]))
    sys.exit(main())
