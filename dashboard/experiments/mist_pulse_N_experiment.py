"""mist_pulse_N_experiment.py - Mist Maker Experiment #2.

How far does the humidity rise for N pulses of mist, and how long does it take?

    Start, once:
    a. Fan on 1 hr, to dry the box out
    b. Everything off for 1 hr, so there is a steady "before"

    Then nine rounds, with 10, 15, 20 ... 50 pulses (5 + 5N, N = 1 to 9):
    1. Mist, that many pulses of 5 s on / 5 s off
    2. Wait 6 hr
    3. Fan on 1 hr
    4. Fan off 1 hr

It ends by itself after the round with 50 pulses: about 3 days and 3 hours.
Ctrl+C ends it sooner.

    python mist_pulse_N_experiment.py --dry-run   # print the steps, send nothing
    python mist_pulse_N_experiment.py --hour 60   # rehearsal: each hour takes 60 s
    python mist_pulse_N_experiment.py             # the real run
    python mist_pulse_N_experiment.py --start-pulses 25   # carry on from 25

--start-pulses is for a run that was cut short. The start (fan, then
everything off) is done again first.

THE RECORD
    mist_pulse_N_experiment.txt, next to this script:

        Mist pulse N experiment at Inside Box 1 (10 to 50 pulses, 5s on / 5s off)
        Time Record
        2026-12-17 07:00:05 Fan on 100% (T 28.6 C, RH 80.3%)
        2026-12-17 08:00:10 All off (T 28.5 C, RH 71.8%)
        Repeat 1 (N = 1, 10 pulses)
        2026-12-17 09:00:15 Mist 10 pulses (T 28.4 C, RH 72.0%)
        2026-12-17 09:02:00 Wait (T 28.4 C, RH 76.1%)
        ...
        2026-12-20 10:05:00 Finished
        experiment end

THE PULSES ARE NOT COUNTED
    The relay makes the pulses itself, so N pulses are one ON that lasts
    N x 10 s less the last 5 s off. If the relay's 5 s is not quite 5 s the
    error grows with N: 1% is 5 s by pulse 50, enough to gain or lose one.
    Count the 50 by eye once before trusting the numbers.

Everything else (timing from the Pi's RESPONSE, what happens on an error, the
other options) is the same as mist_pulse_experiment.py, which this imports.
"""

import sys
from pathlib import Path

from mist_pulse_experiment import (
    MIST_OFF_SECONDS, MIST_ON_SECONDS, make_parser, mist_seconds, parse, run_experiment)

# The backend cuts a mist run at 600 s, which is 60 pulses.
PULSES = range(10, 51, 5)
WAIT_HOURS = 6          # after the mist, for the humidity to finish rising

RECORD = Path(__file__).resolve().with_suffix(".txt")


def main():
    p = make_parser("Mist Maker Experiment #2")
    p.add_argument("--start-pulses", type=int, default=PULSES[0], choices=PULSES,
                   help=f"pulses in the first round (default {PULSES[0]})")
    args = parse(p)

    # N is the row in the results table, so it does not depend on the start.
    rounds = [(pulses, f"Mist {pulses} pulses", f"N = {n}, {pulses} pulses")
              for n, pulses in enumerate(PULSES, 1) if pulses >= args.start_pulses]

    if args.dry_run:
        print(f"Location: {args.location}")
        print(f"Start: mist OFF, fan {args.duty:g}% for {args.hour} s")
        print(f"       fan OFF, everything off for {args.hour} s")
        print(f"Then {len(rounds)} rounds:")
        total = 2 * args.hour
        for pulses, _, note in rounds:
            mist_total, mist_run = mist_seconds(pulses)
            total += mist_total + (WAIT_HOURS + 2) * args.hour
            print(f"  {note}: mist ON for {mist_run} s ({mist_total} s counted)")
        print(f"After the mist in each round: mist OFF and wait {WAIT_HOURS * args.hour} s, "
              f"fan {args.duty:g}% for {args.hour} s, fan OFF for {args.hour} s")
        print(f"Then it ends. About {total / 3600:.1f} hours in all.")
        print("Every time is counted from the Pi's RESPONSE.")
        return 0

    title = (f"Mist pulse N experiment at {args.location} "
             f"({rounds[0][0]} to {PULSES[-1]} pulses, "
             f"{MIST_ON_SECONDS}s on / {MIST_OFF_SECONDS}s off)")
    return run_experiment(args, RECORD, title, rounds, WAIT_HOURS)


if __name__ == "__main__":
    sys.exit(main())
