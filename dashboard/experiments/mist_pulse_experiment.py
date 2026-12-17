"""mist_pulse_experiment.py - Mist Maker Experiment #1.

    Start, once:
    a. Fan on 1 hr, to dry the box out
    b. Everything off for 1 hr, so there is a steady "before"

    Then, until you press Ctrl+C:
    1. Mist, 5 loops of 5 s on / 5 s off
    2. Wait 3 hr
    3. Fan on 1 hr
    4. Fan off 1 hr

From the second round on, the hour with the fan off is the "before".

Runs on the backend PC and drives the hardware through the dashboard API.
Python 3 only, nothing to install.

    python mist_pulse_experiment.py --dry-run   # print the steps, send nothing
    python mist_pulse_experiment.py --hour 60   # rehearsal: each hour takes 60 s
    python mist_pulse_experiment.py             # the real run, about 5 hours a round

THE RECORD
    mist_pulse_experiment.txt, next to this script: when each part started,
    and the temperature and humidity at that moment.

        Mist pulse experiment at Inside Box 1 (5 loops, 5s on / 5s off)
        Time Record
        2026-12-15 07:00:05 Fan on 100% (T 28.6 C, RH 80.3%)
        2026-12-15 08:00:10 All off (T 28.5 C, RH 71.8%)
        Repeat 1
        2026-12-15 09:00:15 Mist 5 loops (T 28.4 C, RH 72.0%)
        2026-12-15 09:01:05 Wait (T 28.4 C, RH 74.5%)
        2026-12-15 12:01:10 Fan on 100% (T 28.1 C, RH 82.0%)
        2026-12-15 13:01:15 Fan off (T 28.0 C, RH 70.2%)
        Repeat 2
        2026-12-15 14:01:20 Mist 5 loops (T 28.2 C, RH 71.5%)
        ...
        2026-12-15 17:30:00 Stopped by Ctrl+C
        experiment end

    T and RH are the last reading taken at or before that time by the sensor
    at the same location (each of them, named, if there are several). Sensors
    upload about once a minute, so a value is filled in a little after its
    line appears. Everything between the parts is in the database.

    Ctrl+C is the normal way to end, so it writes "experiment end", which is
    what experiment_manager.py looks for. An error does not. A .txt left from
    an earlier run is moved into results/ when a new run starts, and the new
    run begins again from the top.

WHEN THE CLOCK STARTS
    A step is timed from the Pi's RESPONSE row in actuatorlog, never from when
    the command was sent. The script waits for that row to arrive, then counts
    from the time written in it, which is when the hardware really switched.
    No RESPONSE within --timeout stops the experiment.

THE HOUR OFF AT THE START
    Counted from when both Pis have confirmed OFF. If anyone switches the mist
    or fan on meanwhile, the experiment stops before misting: the "before"
    would not be one.

THE MIST STEP IS ONE COMMAND
    The relay does the 5 s on / 5 s off by itself while it is ON, so the five
    loops are one ON. It asks for 45 s, not 50: the fifth burst ends at 45 s
    and the Pi can stop a few seconds late (it checks every `Poll` seconds),
    so 45 lands in the last 5 s off and 50 could let a sixth burst start.

IF SOMETHING GOES WRONG
    Ctrl+C or an error turns the mister and the fan off and ends the
    experiment; it does not carry on to the next round. Both runs also carry
    a duration, so the Pi ends them on its own if this PC or the network dies.

mist_pulse_N_experiment.py imports this file and runs the same parts with a
growing number of pulses, so keep the two together.
"""

import argparse
import ctypes
import itertools
import json
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path

LOOPS = 5
WAIT_HOURS = 3          # after the mist, for the humidity to finish rising
MIST_ON_SECONDS = 5
MIST_OFF_SECONDS = 5

MIST_TYPE = "Mist Maker"
FAN_TYPE = "FAN"

# How far the Pi's clock may disagree with the server's before the time in a
# RESPONSE row is not trusted.
CLOCK_SLACK_MS = 2000

RECORD = Path(__file__).resolve().with_suffix(".txt")
TIME_FORMAT = "%Y-%m-%d %H:%M:%S"
END_LINE = "experiment end"

# A reading older than this is not "the value at the start".
READING_MAX_AGE = timedelta(minutes=5)
READING_POLL_SECONDS = 15

# A sensor that has sent nothing for this long after a part started is not
# waited for any more. Inside the one hour that readings() looks back.
READING_GIVE_UP = timedelta(minutes=30)

# No proxy: the backend is on this PC or the local network.
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class ExperimentError(Exception):
    """Something that means the experiment cannot go on."""


def say(text):
    print(f"[{datetime.now():%H:%M:%S}] {text}", flush=True)


# ---------------------------------------------------------------------------
# Dashboard API
# ---------------------------------------------------------------------------

class Dashboard:
    def __init__(self, base_url, timeout):
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout      # longest wait for a RESPONSE, in seconds

    def _request(self, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(
            self.base_url + path, data=data,
            headers={"Content-Type": "application/json"})
        try:
            with OPENER.open(req, timeout=5) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            # The backend answered and said no. Trying again will not help.
            detail = e.read().decode(errors="replace")[:200]
            raise ExperimentError(f"backend refused {path}: {e.code} {detail}")

    def actuators(self):
        """(server time in ms, {groupID: row})"""
        reply = self._request("/api/actuators")
        return reply["serverEpochMs"], {a["groupID"]: a for a in reply["actuators"]}

    def readings(self, location):
        """{sensor name: [(time, temperature, humidity), ...]}, oldest first,
        for every sensor at `location` over the last hour."""
        found = {}
        for row in self._request("/api/logs?hours=1"):
            if ((row["locationName"] or "").lower() != location.lower()
                    or row["temperature"] is None or row["humidity"] is None):
                continue
            when = datetime.fromisoformat(row["datetime"].replace("Z", "+00:00"))
            found.setdefault(f"{row['sensorType']} {row['groupID']}", []).append(
                (when, float(row["temperature"]), float(row["humidity"])))
        return found

    def wait_ready(self):
        give_up = time.monotonic() + self.timeout
        while True:
            try:
                return self._request("/api/time")
            except OSError as e:
                if time.monotonic() >= give_up:
                    raise ExperimentError(f"cannot reach the backend: {e}")
                say(f"backend not answering ({e}), trying again")
                time.sleep(2)

    def send(self, group_id, action, duty=None, seconds=None, retry=True):
        """Issue a command and return its actionID.

        With retry=False it is sent once only, so first wait until the backend
        is answering: a short outage must not end a run of many hours.
        """
        if not retry:
            self.wait_ready()

        body = {"groupID": group_id, "action": action, "triggerSource": "AUTOMATION"}
        if duty is not None:
            body["pwmDutyPercent"] = duty
        if seconds is not None:
            body["durationSeconds"] = seconds

        give_up = time.monotonic() + self.timeout
        while True:
            try:
                reply = self._request("/api/actuatorCommand", body)
                break
            except OSError as e:
                if not retry or time.monotonic() >= give_up:
                    raise ExperimentError(f"cannot reach the backend: {e}")
                say(f"backend not answering ({e}), trying again")
                time.sleep(2)

        if seconds is not None and reply["durationSeconds"] != seconds:
            raise ExperimentError(
                f"asked for {seconds} s but the backend allowed {reply['durationSeconds']} s")
        return reply["actionID"]

    def wait_for_response(self, group_id, action_id):
        """Block until the Pi's RESPONSE to `action_id` is in actuatorlog.

        Returns (monotonic time the hardware switched, that time in epoch ms).
        """
        give_up = time.monotonic() + self.timeout
        while True:
            try:
                server_ms, places = self.actuators()
                now = time.monotonic()
            except OSError as e:
                say(f"backend not answering ({e}), trying again")
            else:
                row = places.get(group_id)
                if row is None:
                    raise ExperimentError(f"place {group_id} is gone from the dashboard")
                if row["lastCommandID"] != action_id:
                    raise ExperimentError(
                        f"another command ({row['lastCommandID']}) replaced ours "
                        f"({action_id}) - is someone using the dashboard?")

                ran_ms = row["lastCommandRanAtMs"]
                if ran_ms is not None:
                    earliest = row["lastCommandAtMs"] - CLOCK_SLACK_MS
                    if earliest <= ran_ms <= server_ms + CLOCK_SLACK_MS:
                        return now - (server_ms - ran_ms) / 1000, ran_ms
                    say("WARNING: the Pi's clock is wrong, "
                        "counting from when the RESPONSE arrived instead")
                    return now, server_ms

            if time.monotonic() >= give_up:
                raise ExperimentError(
                    f"no RESPONSE to command {action_id} after {self.timeout:.0f} s "
                    "- is the Pi's service running?")
            time.sleep(1)


def find_place(places, actuator_type, location):
    """The one place of this type at this location."""
    found = [a for a in places.values()
             if (a["type"] or "").lower() == actuator_type.lower()
             and (a["locationName"] or "").lower() == location.lower()]
    if len(found) == 1:
        return found[0]

    known = "\n".join(f"  {a['type']} @ {a['locationName']}" for a in places.values())
    raise ExperimentError(
        f"found {len(found)} '{actuator_type}' at '{location}', need exactly 1. "
        f"The dashboard has:\n{known or '  (no actuators)'}")


# ---------------------------------------------------------------------------
# Experiment
# ---------------------------------------------------------------------------

class Record:
    """The .txt file. Rewritten whole each time, because the T and RH of a part
    arrive after its line does."""

    def __init__(self, dash, location, path, title):
        self.dash = dash
        self.location = location
        self.path = path
        self.title = title
        self.parts = []         # [start time, label, value text or None, repeat]
        self.repeat = 0         # 0 before the first round
        self.headings = {}      # repeat: its heading
        self.tail = []
        self._archive()
        self.save()

    def _archive(self):
        """Move an earlier run's .txt out of the way, never over another file."""
        if not self.path.exists():
            return
        finished = self.path.read_text(encoding="utf-8").strip().endswith(END_LINE)
        results = self.path.parent / "results"
        results.mkdir(exist_ok=True)
        target = results / (f"{self.path.stem}_{datetime.now():%Y-%m-%d_%H%M%S}"
                            f"{'' if finished else '_stopped'}.txt")
        self.path.rename(target)
        say(f"moved the previous record to {target}")

    def save(self):
        lines = [self.title, "Time Record"]
        shown = 0
        for when, label, value, repeat in self.parts:
            if repeat != shown:
                lines.append(self.headings[repeat])
                shown = repeat
            lines.append(f"{when:{TIME_FORMAT}} {label}" + (f" ({value})" if value else ""))
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text("\n".join(lines + self.tail) + "\n", encoding="utf-8")
        tmp.replace(self.path)

    def start_repeat(self, note):
        self.repeat += 1
        self.headings[self.repeat] = f"Repeat {self.repeat}" + (f" ({note})" if note else "")
        say(f"=== {self.headings[self.repeat]} === (Ctrl+C to stop)")

    def start_part(self, when, label):
        self.parts.append([when, label, None, self.repeat])
        self.save()

    def finish(self, *tail):
        self.tail = list(tail)
        self.save()

    def pending(self):
        return [p for p in self.parts if p[2] is None]

    def fill(self, final=False):
        """Add T and RH to the parts whose readings have arrived.

        A value is settled once every sensor has a reading from after the
        start: before that, a closer one could still be on its way. `final`,
        or a part older than READING_GIVE_UP, takes the best there is.
        """
        if not self.pending():
            return
        try:
            sensors = self.dash.readings(self.location)
        except (OSError, ExperimentError) as e:
            say(f"could not read the sensors: {e}")
            if not final:
                return
            sensors = {}

        for part in self.pending():
            start = part[0]
            arrived = sensors and all(rows[-1][0] > start for rows in sensors.values())
            waited = datetime.now().astimezone() - start > READING_GIVE_UP
            if not (arrived or waited or final):
                continue

            values = []
            for name, rows in sorted(sensors.items()):
                before = [r for r in rows if start - READING_MAX_AGE <= r[0] <= start]
                if before:
                    _, t, rh = before[-1]
                    values.append((name, f"T {t:.1f} C, RH {rh:.1f}%"))

            if len(sensors) == 1 and values:
                part[2] = values[0][1]
            else:
                part[2] = "; ".join(f"{n}: {v}" for n, v in values) or "no reading"
            say(f"  at the start of {part[1]}: {part[2]}")
        self.save()


def wait_until(deadline, label, record):
    """Sleep until a monotonic deadline, filling in sensor values meanwhile."""
    next_note = time.monotonic() + 600
    next_fill = time.monotonic() + READING_POLL_SECONDS
    while (left := deadline - time.monotonic()) > 0:
        if time.monotonic() >= next_note:
            say(f"  {label}: {left / 60:.0f} min left")
            next_note += 600
        # Not in the last seconds, so a slow reply cannot delay the next part.
        if time.monotonic() >= next_fill and left > 10:
            record.fill()
            next_fill = time.monotonic() + READING_POLL_SECONDS
        time.sleep(max(0, min(deadline - time.monotonic(), 1)))


def switch(dash, group_id, action, **command):
    """Send a command and wait for its RESPONSE. Returns its actionID and the
    moment the hardware switched, as (actionID, monotonic, datetime).

    `command` is passed to Dashboard.send: duty, seconds, retry.
    """
    action_id = dash.send(group_id, action, **command)
    started, ran_ms = dash.wait_for_response(group_id, action_id)
    return action_id, started, datetime.fromtimestamp(ran_ms / 1000).astimezone()


def run_part(dash, record, label, group_id, action, count, **command):
    """One part of the experiment: `count` seconds, from the RESPONSE."""
    say(f"{label}: sending {action}")
    _, started, ran_at = switch(dash, group_id, action, **command)
    record.start_part(ran_at, label)
    say(f"{label}: RESPONSE received, started {ran_at:%H:%M:%S}, counting {count} s from then")
    wait_until(started + count, label, record)


def run_all_off(dash, record, group_ids, count):
    """Everything off for `count` seconds, from when the last one confirmed."""
    label = "All off"
    say(f"{label}: sending OFF to the mist and fan")
    done = [(group_id, *switch(dash, group_id, "OFF")) for group_id in group_ids]
    started, ran_at = max((d[2], d[3]) for d in done)

    record.start_part(ran_at, label)
    say(f"{label}: both confirmed OFF at {ran_at:%H:%M:%S}, counting {count} s from then")
    wait_until(started + count, label, record)

    # Still the newest command at both places, or this raises.
    for group_id, action_id, *_ in done:
        dash.wait_for_response(group_id, action_id)


def all_off(dash, group_ids):
    """Best effort: one failing must not stop the other being turned off."""
    dash.timeout = min(dash.timeout, 10)    # we are leaving, do not hang on
    for group_id in group_ids:
        try:
            dash.send(group_id, "OFF")
        except Exception as e:
            say(f"COULD NOT SEND OFF to place {group_id}: {e} - check the hardware")


def keep_awake(on):
    """Stop Windows going to sleep part-way through."""
    if sys.platform == "win32":
        ES_CONTINUOUS, ES_SYSTEM_REQUIRED = 0x80000000, 0x00000001
        ctypes.windll.kernel32.SetThreadExecutionState(
            ES_CONTINUOUS | (ES_SYSTEM_REQUIRED if on else 0))


def mist_seconds(pulses):
    """(length of the mist part, how long to ask the Pi for). See the header."""
    total = pulses * (MIST_ON_SECONDS + MIST_OFF_SECONDS)
    return total, total - MIST_OFF_SECONDS


def make_parser(description):
    p = argparse.ArgumentParser(description=description)
    p.add_argument("--url", default="http://127.0.0.1:5000", help="backend address")
    p.add_argument("--location", default="Inside Box 1",
                   help="where the mister, fan and sensor are (default Inside Box 1)")
    p.add_argument("--duty", type=float, default=100, help="fan speed in percent (default 100)")
    p.add_argument("--hour", type=int, default=3600,
                   help="seconds in each hour of the plan; use a small number to rehearse")
    p.add_argument("--timeout", type=float, default=120,
                   help="longest wait for a RESPONSE, in seconds (default 120)")
    p.add_argument("--dry-run", action="store_true", help="print the steps and exit")
    return p


def parse(p):
    args = p.parse_args()
    if not 0 < args.duty <= 100:
        p.error("--duty must be above 0 and at most 100")
    if not 1 <= args.hour <= 3600:
        p.error("--hour must be 1 to 3600")
    return args


def run_experiment(args, path, title, rounds, wait_hours):
    """The start, then one round for each of `rounds`, then everything off.

    `rounds` gives (pulses, label of the mist part, note for the heading) and
    may never end. Returns the exit code.
    """
    dash = Dashboard(args.url, args.timeout)
    touched = []
    record = None

    def stopped(reason, *tail):
        say(reason)
        all_off(dash, touched)      # first: the hardware matters most
        if record:
            record.fill(final=True)
            record.finish(f"{datetime.now():{TIME_FORMAT}} {reason}", *tail)

    keep_awake(True)
    try:
        try:
            _, places = dash.actuators()
        except OSError as e:
            raise ExperimentError(f"cannot reach the backend at {args.url}: {e}")

        mist = find_place(places, MIST_TYPE, args.location)["groupID"]
        fan = find_place(places, FAN_TYPE, args.location)["groupID"]

        record = Record(dash, args.location, path, title)
        say(f"{title}, record: {path}")
        touched = [mist, fan]

        if not dash.readings(args.location):
            say(f"WARNING: no sensor at '{args.location}' has sent a reading in the last hour")

        # Confirmed before the fan starts, so it cannot be drying a box that is
        # still being misted.
        say("sending mist OFF")
        switch(dash, mist, "OFF")

        run_part(dash, record, f"Fan on {args.duty:g}%", fan, "SET_SPEED", args.hour,
                 duty=args.duty, seconds=args.hour)
        run_all_off(dash, record, (mist, fan), args.hour)

        for pulses, label, note in rounds:
            record.start_repeat(note)
            mist_total, mist_run = mist_seconds(pulses)

            # Not retried: a lost reply could mean it was accepted, and a
            # second ON would start the mist again.
            run_part(dash, record, label, mist, "ON", mist_total,
                     seconds=mist_run, retry=False)

            # The Pi's timer has already stopped the mister. This OFF confirms
            # it, and gives the wait a RESPONSE to count from.
            run_part(dash, record, "Wait", mist, "OFF", wait_hours * args.hour)
            run_part(dash, record, f"Fan on {args.duty:g}%", fan, "SET_SPEED", args.hour,
                     duty=args.duty, seconds=args.hour)
            run_part(dash, record, "Fan off", fan, "OFF", args.hour)

        stopped("Finished", END_LINE)
        return 0
    except KeyboardInterrupt:
        stopped("Stopped by Ctrl+C", END_LINE)
        return 0
    except Exception as e:
        stopped(f"STOPPED: {e}")
        if not isinstance(e, ExperimentError):
            raise       # a bug: show where, now the hardware is off
        return 1
    finally:
        keep_awake(False)


def main():
    args = parse(make_parser("Mist Maker Experiment #1"))

    if args.dry_run:
        mist_total, mist_run = mist_seconds(LOOPS)
        print(f"Location: {args.location}")
        print(f"Start: mist OFF, fan {args.duty:g}% for {args.hour} s")
        print(f"       fan OFF, everything off for {args.hour} s")
        print(f"1. Mist ON for {mist_run} s, {mist_total} s counted "
              f"({LOOPS} loops of {MIST_ON_SECONDS} s on / {MIST_OFF_SECONDS} s off)")
        print(f"2. Mist OFF, wait {WAIT_HOURS * args.hour} s")
        print(f"3. Fan {args.duty:g}% for {args.hour} s")
        print(f"4. Fan OFF, wait {args.hour} s")
        print(f"Then 1 to 4 again, until Ctrl+C. One round is about "
              f"{(mist_total + (WAIT_HOURS + 2) * args.hour) / 60:.0f} min.")
        print("Every time is counted from the Pi's RESPONSE.")
        return 0

    title = (f"Mist pulse experiment at {args.location} "
             f"({LOOPS} loops, {MIST_ON_SECONDS}s on / {MIST_OFF_SECONDS}s off)")
    rounds = itertools.repeat((LOOPS, f"Mist {LOOPS} loops", ""))
    return run_experiment(args, RECORD, title, rounds, WAIT_HOURS)


if __name__ == "__main__":
    sys.exit(main())
