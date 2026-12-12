# Install

The ordered steps, in one place. Each `README.md` keeps its *why*; this file is
the *what, in order*.

Two things to stand up: **the PC** (database + backend, which now also serves
the dashboard) and **each Pi** (sensor, actuator, or both).

---

## Part 1 — the PC

### 1. Database

Which path you take depends on whether you already have a database.

**A brand new database** — one command, no database to create first, because
the file creates `sensor_dashboard_v4` itself:

```bash
mysql -u root -p < database/Database_v4.sql
```

It starts with `DROP DATABASE IF EXISTS sensor_dashboard_v4`, so it is only
for building new. It ends by printing the table list and the version stamp.

**A V4 database made before 2026-12-12** needs two more columns. This adds them
and changes nothing else. Run it once, before starting the new backend:

```bash
mysql -u root -p < database/M010_sensor_uid.sql
```

**Moving from v3.6** — `sensor_dashboard_v3_6` holds every reading you have.
Build V4 next to it, then copy the data across. The copy only reads v3.6, so
v3.6 stays as it is: the archive, and the way back.

```bash
mysqldump -u root -p sensor_dashboard_v3_6 > v3_6_backup.sql
sudo systemctl stop mist fan "sensor@*" "dht22@*"      # on each Pi
mysql -u root -p < database/Database_v4.sql
mysql -u root -p < database/migrate_v3.6_to_v4.sql
```

The migration refuses to run into a V4 database that already has devices in
it; rebuild with `Database_v4.sql` and run it again. It prints the row counts
of both databases side by side, and every place it made with the v3.6 IDs that
ended up there. Every deviceID, sensorID, actuatorID and actionID keeps its
number, so the Pis carry on without re-registering. How it decides which
hardware is at each place is explained at the top of the file.

**Moving from `sensor_dashboard_v3af`** (or another older v3 database) — make
a copy of it named `sensor_dashboard_v3_6`, bring the copy to v3.6, then do the
same as above. The original is only read. Stop the Pis first. Do this only if
there is no `sensor_dashboard_v3_6` yet:

```bash
mysqldump -u root -p -r v3af_backup.sql sensor_dashboard_v3af
mysql -u root -p -e "CREATE DATABASE sensor_dashboard_v3_6"
mysql -u root -p sensor_dashboard_v3_6 < v3af_backup.sql
mysql -u root -p sensor_dashboard_v3_6 < database/archive/Database_v3.6_upgrade.sql
mysql -u root -p < database/Database_v4.sql
mysql -u root -p < database/migrate_v3.6_to_v4.sql
```

Nothing else in `database/archive/` is an install path.

PowerShell has no `<`. Put the command in `cmd /c "..."` there.

### 2. Grant the app user

Easy to forget, and the symptom is only "backend cannot connect". Schema work
needs root; the backend deliberately does not have `ALTER`.

```bash
mysql -u root -p -e "GRANT SELECT, INSERT, UPDATE, DELETE ON sensor_dashboard_v4.* TO 'seniordashboard'@'%'; FLUSH PRIVILEGES;"
```

Then set `DB_NAME=sensor_dashboard_v4` in `dashboard/backend/.env` and
restart the backend.

### 3. Backend

```bash
cp dashboard/backend/.env.example dashboard/backend/.env
```

Then edit **one line** — `DB_PASS`. Every other value in `.env.example` is
already the real one.

```bash
cd dashboard/backend
npm install
npm start
```

### 4. Open the dashboard

```
http://<backend-pc-address>:5000/html/
```

The backend serves the frontend, so there is **no second `npm install`, no
second process, and no IP address to edit**. `frontend/js/config.js` derives the
API base from the page's own origin.

---

## Part 2 — each Pi

### 4.5 A brand new Pi — OS setup first

Skip this on a Pi that has already run this system. On a fresh image, these
three things have to be right before any of the rest works.

```bash
sudo apt update
sudo apt install python3-pip python3-venv
```

**Timezone — the one that silently corrupts data if you skip it.** Timestamps
are stored in **local time**, matching the existing rows and the dashboard: the
PC sends unambiguous epoch milliseconds and the Pi formats them locally. A Pi in
the wrong zone writes readings hours off, and nothing errors.

```bash
sudo timedatectl set-timezone Asia/Bangkok      # same zone as the backend PC
```

**Turn off `systemd-timesyncd`.** It sits in the background failing to reach
public NTP servers these Pis cannot see, and it can refuse or overwrite the
clock this system sets.

```bash
sudo timedatectl set-ntp false
```

`sync_clock.py` does this too before stepping the clock, so it is belt and
braces — but a Pi that has never run it yet is better off without timesyncd
fighting the first boot.

Hardware extras, only if this Pi has them:

```bash
sudo raspi-config      # Interface Options -> Serial Port, for the C5A wind sensor
                       # login shell over serial: NO, hardware serial: YES
sudo apt install pigpio && sudo systemctl enable --now pigpiod   # for the fan
```

### 5. Copy the code — one flat directory

The Pi code comes in three parts. Each is a folder in the full project and its
own GitHub repo:

| Part | Project folder | GitHub repo | Goes on |
|---|---|---|---|
| common | `pi/common/` | `Korawit-chn/sp_piAll` | **every Pi** |
| sensor | `pi/sensor/` | `Korawit-chn/sp_piSensor` | a Pi with a sensor |
| actuator | `pi/actuator/` | `Korawit-chn/sp_piActuator` | a Pi with the mist maker or fan |

**On the Pi there is no split.** The parts only say which files belong on which
kind of device; on the Pi everything goes into one directory.

| Device | Files | Config | Unit |
|---|---|---|---|
| wind sensor | `C5A.py` | `config_C5A.txt` | `sensor@C5A` |
| temp / humidity sensor | `dht22.py` | `config_dht22.txt` | `sensor@dht22` |
| an extra DHT22 on the same Pi | *(same script)* | `config_dht22_<name>.txt` | `dht22@<name>` |
| mist maker | `mist_relay_control.py` + `mist_trigger.py` | `config.txt` | `mist` |
| fan | `fan_control.py` | `config_fan.txt` | `fan` |
| *(every Pi)* | `device_agent.py`, `sync_clock.py`, `pi_common/`, `networkList.txt`, `requirements.txt` | `config_device.txt` | `device-agent`, `sensor-timesync` |

On the Pi they all sit in one directory, scripts and the lib folder side by
side:

```
/home/pi/sp_dashboard/
    dht22.py  C5A.py  sync_clock.py
    mist_relay_control.py  mist_trigger.py  fan_control.py
    device_agent.py
    config_device.txt  config_dht22.txt  config_C5A.txt  config.txt  config_fan.txt
    networkList.txt   device_uuid.txt   requirements.txt
    pi_common/
```

First get each part this Pi needs into `~/src/`. Either clone its repo — on
the **newest `vN.N.N` branch**, not `main`, which is still near the first
release; each repo has its own version number — or copy the matching `pi/`
folder from the full project. Both give the same files at the top level:

```bash
git clone -b <newest version> https://github.com/Korawit-chn/sp_piAll.git      ~/src/common
git clone -b <newest version> https://github.com/Korawit-chn/sp_piSensor.git   ~/src/sensor     # sensor Pi
git clone -b <newest version> https://github.com/Korawit-chn/sp_piActuator.git ~/src/actuator   # actuator Pi
```

Then flatten them into the one directory:

```bash
mkdir -p ~/sp_dashboard

cp ~/src/common/*.py ~/src/common/*.txt ~/sp_dashboard/          # always
cp -r ~/src/common/pi_common ~/sp_dashboard/                     # always

cp ~/src/sensor/*.py ~/src/sensor/config*.txt ~/sp_dashboard/        # sensor Pi
cp ~/src/actuator/*.py ~/src/actuator/config*.txt ~/sp_dashboard/    # actuator Pi
```

A Pi that does both gets both sets in the same directory. That is what makes
`device_uuid.txt` and `networkList.txt` shared by construction — one of each,
nothing to symlink and nothing that can drift.

`pi_common/` is the **only** lib folder. It used to be two — `sensorVPD` and
`pi_common` — which was the same repo split leaking into the Pi.

The `deploy/` folders stay in `~/src/`; steps 7 and 9 copy units from there.

### 6. Python environment

```bash
python3 -m venv ~/venv
~/venv/bin/pip install -r ~/sp_dashboard/requirements.txt
```

That is the whole install. `pi_common/` needs no packaging step — it is a plain
lib folder in the same directory as the scripts, and both `python script.py`
and `python -m` put that directory first on `sys.path`.

### 7. Clock step and device agent — on every Pi

Two units, both from the common part, both on every Pi whatever hardware it has.

```bash
sudo cp ~/src/common/deploy/sensor-timesync.service /etc/systemd/system/
sudo cp ~/src/common/deploy/device-agent.service /etc/systemd/system/
sudo cp ~/src/common/deploy/010-timesync-sudoers /etc/sudoers.d/010-timesync
sudo systemctl daemon-reload

sudo systemctl enable --now sensor-timesync
sudo systemctl enable --now device-agent
```

**`sensor-timesync`** runs `sync_clock.py` once at boot, as root, and steps the
system clock from the backend. It is `Type=oneshot` with `Before=sensor@.service`,
which is the whole reason it is a unit and not a cron job: systemd will not
start a sampling loop until it has finished. A Pi has no RTC, so this runs on
every boot, not once ever.

It is needed on actuator-only Pis too — `device-agent.service` has
`Wants=sensor-timesync.service`, and `cache.cleanup()` compares the raw system
clock against corrected timestamps.

**`device-agent`** is the only thing that reports whether a Pi is alive. It
identifies itself by the device UUID.

It also registers the Pi itself, with the location in `config_device.txt`
(step 8). Without one, a heartbeat is rejected until a sensor or actuator client
on that Pi registers, and the agent simply retries, so the order does not matter.

It also measures the clock offset for the whole Pi and publishes it to
`/run/sp_dashboard/clock.json`, which is where the sensor clients now read it
from. **If the agent is not running, sensors fall back to the coarse
boot-stepped clock and stamp every reading `ESTIMATED`** — they say so once in
the journal rather than failing.

`device_uuid.txt` is minted on first start by whichever client runs first, and
every other client on the Pi reads that same file.

### 8. Backend address list

One `networkList.txt` in the Pi's directory — one backend address per line, no
port and no scheme.

```bash
nano ~/sp_dashboard/networkList.txt
```

Every client reads it. `$SENSOR_NETWORK_LIST` / `$MIST_NETWORK_LIST` /
`$SP_NETWORK_LIST` override it per service if you need one pointed elsewhere on
the bench.

Then say where **this Pi itself** sits, in `config_device.txt`:

```bash
nano ~/sp_dashboard/config_device.txt
sudo systemctl restart device-agent
```

```
Location: Dome 1
Name: Dome 1 sensor Pi
```

This is not where its sensors, mister or fan are. Each of those has its own
`Location` in its own config (step 9), because one Pi can serve several places.
`Name` is optional and is what the Devices list shows. With `Location` left
empty everything still works, and the Pi's location stays blank.

**Updating a Pi that is already set up?** The `*.txt` files in step 5 are this
Pi's settings. Copy only the `.py` files and `pi_common/`, or its configs and
`networkList.txt` are replaced by the templates. The sensor configs also hold
each sensor's `UID`; without it the sensor gets a new ID.

### 9a. Sensors

One config file per sensor script. The name is the one the script asks for -
`CONFIG_FILE` at the top of `dht22.py` and `C5A.py`:

Step 5 already copied a commented example for each. Edit the one(s) this Pi
has — do **not** copy the mist maker's `config.txt` over them, it is a
different device's file:

```bash
cd ~/sp_dashboard
nano config_dht22.txt         # Type, Location, GPIO
nano config_C5A.txt           # Type, Location   (only if this Pi has one)
```

```
Type: DHT22
Location: Inside Dome 1
GPIO: D17
```

Then the sampling loops. The unit is **templated** — one file for every sensor,
so a two-sensor Pi is two `enable` commands rather than two hand-edited unit
files:

```bash
sudo cp ~/src/sensor/deploy/sensor@.service /etc/systemd/system/
sudo systemctl daemon-reload

sudo systemctl enable --now sensor@dht22
sudo systemctl enable --now sensor@C5A      # only if this Pi has one
```

On its first start each script adds a `UID:` line to its config. That is the
sensor's identity: **keep it, and the sensor keeps its ID** through restarts, a
new pin, a new location or a new Pi.

**A second DHT22 on this Pi**, at the same location or another one:

```bash
grep -v '^UID:' config_dht22.txt > config_dht22_right.txt   # copy without the UID
nano config_dht22_right.txt                                 # its own GPIO

sudo cp ~/src/sensor/deploy/dht22@.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now dht22@right
```

(`sensor-timesync` was installed in step 7 — it is on every Pi, not just
sensor ones.)

`sensor@dht22` runs `dht22.py`. The instance name is the script's filename
without `.py`, and it is **case-sensitive**: `C5A.py` needs `sensor@C5A`.

The unit does **not** say which config to read — the script does, via
`CONFIG_FILE` at its top (`config_dht22.txt`, `config_C5A.txt`). Rename a config
and you change that one line. It also means `python3 dht22.py` on the bench
reads exactly what the service reads, instead of falling back to the mist
maker's `config.txt` on a Pi that runs both.

### 9b. Mist maker

```bash
cd ~/sp_dashboard
nano config.txt               # Type, Location, GPIO, MaxRun

sudo cp ~/src/actuator/deploy/mist.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now mist
```

### 9c. Fan

Needs the pigpio daemon — a system package, not a wheel:

```bash
sudo apt install pigpio
sudo systemctl enable --now pigpiod
```

```bash
cd ~/sp_dashboard
nano config_fan.txt           # Type, Location, PwmPin, TachPin, OnDuty

sudo cp ~/src/actuator/deploy/fan.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now fan
```

`PwmPin` must be a **hardware** PWM pin — 12, 13, 18 or 19. Check the fan's
datasheet for `PulsesPerRev` before trusting the rpm the dashboard shows; two
is right for almost every PC fan.

Bench it without touching the backend:

```bash
~/venv/bin/python3 fan_control.py 50      # hold 50%, print rpm
```

### 10. Check it

```bash
journalctl -u device-agent -f
journalctl -u sensor@dht22 -f
journalctl -u mist -f
journalctl -u fan -f
```

Then the dashboard: the Pi should appear under **Devices** within a minute, and
readings should start plotting.

**Confirm the units will come back after a reboot.** Copying a `.service` file
does nothing on its own — `enable` is what makes systemd start it at boot, and
it is easy to run `start` by mistake and think you are done:

```bash
systemctl is-enabled sensor-timesync device-agent sensor@dht22 mist fan
```

Every one that applies to this Pi must print `enabled`. `static`, `disabled` or
`Failed to get unit file state` means it will not survive a reboot. The honest
test is `sudo reboot`, then check the dashboard again.

```bash
timedatectl                    # "NTP service: inactive" is what we want
```

---

## Troubleshooting

| Symptom | Cause |
|---|---|
| Backend exits with `Database connection failed` | step 2 not done, or `DB_PASS` wrong |
| `STOP_...` table error from a `.sql` file | a guard fired — the table name says which; see step 1 |
| Dashboard panels all say "unavailable" | you are not opening it via the backend — use `:5000/html/`, not a `file://` path |
| Pi logs `Cannot read ...networkList.txt` | step 8 — the message names the exact path it expected |
| A Pi shows OFFLINE but is uploading readings | `device-agent` is not enabled on it — step 7 |
| Every reading stamps `ESTIMATED` | same: no agent, so no published clock offset |
| A Pi appears twice under Devices | two `device_uuid.txt` files — the directory is not flat, check step 5 |
| `ModuleNotFoundError: pi_common` | `pi_common/` was not copied into the Pi's directory, or the unit's `WorkingDirectory` is wrong — step 5 |
| `cannot reach pigpiod` | `sudo systemctl enable --now pigpiod` — step 9c |
| Fan rpm looks doubled or halved | `PulsesPerRev` in `config_fan.txt` does not match the fan |
| Sensor registers but no readings | check `Type`/`Location` in the config named after the instance |

## What each README still covers

Paths are in the full project folder. Each Pi repo carries its own `README.md`
at the top level; `docs/` is not in any repo.

- [`pi/common/README.md`](pi/common/README.md) — the device agent, clock sync, `pi_common/`
- [`pi/sensor/README.md`](pi/sensor/README.md) — timezone, clock sync, config keys
- [`pi/actuator/README.md`](pi/actuator/README.md) — the relay's latching behaviour and drift
- [`database/archive/README.md`](database/archive/README.md) — why the old SQL files are kept
- [`docs/plans/README.md`](docs/plans/README.md) — dashboard background and design plans
