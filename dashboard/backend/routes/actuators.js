// ===========================================================================
// ACTUATOR CONTROL (fan PWM + tach, mist relay)
//
// Same pull model as /api/schedule: the Pi cannot be pushed to, so a "command"
// is just the latest MANUAL/AUTOMATION row in actuatorlog. The Pi polls for it.
// The Pi reports back through POST /api/actuatorState: the real ON/OFF goes to
// actuator.status, and each moment the hardware changed becomes a RESPONSE row,
// which is never picked up as a command. A fan's RESPONSE carries its reading
// (duty, rpm, pulseCount), measured on the Pi after the change. There is no
// periodic telemetry row any more; old SYSTEM rows are history only.
//
// V4: commands and logs belong to the PLACE (ActuatorGroup), not to the
// hardware. The dashboard commands a groupID. The Pi still polls and reports
// with its actuatorID, which is mapped to the place it is fitted at, so a
// replacement mister at the same place picks up where the old one left off.
// See groups.js and docs/plans/v4Plan.md sections 3.3 and 3.5.
// ===========================================================================

const express = require('express')
const router = express.Router()

const { pool } = require('../db')
const { toSqlDateTime, toEpochMs, toInt, toFloat, findOrCreate, asyncRoute } = require('../helpers')
const { ACTUATOR, registerInGroup, currentGroupOf } = require('../groups')
const {
  ACTUATOR_ACTIONS,
  COMMAND_SOURCES,
  ACTUATOR_STATES,
  TIME_CONFIDENCE,
  MAX_MIST_SECONDS,
  MAX_FAN_SECONDS
} = require('../config')

// The answer to a Pi whose actuatorID is not fitted at any place: swapped out,
// or from a database that has been rebuilt. Current actuator clients drop the
// ID and register again on a 404.
function notFitted(res, actuatorID) {
  return res.status(404).json({
    success: false,
    message: `no actuator ${actuatorID} at any place - re-register`
  })
}

// How long a run of each kind may last. Which ACTION carries a duration is the
// same question as which one starts a run: ON is the mist relay starting, and
// SET_SPEED is the fan spinning up. OFF is the END of a run and never carries
// one - giving it a duration would be asking for the fan to stop for a while
// and then do what, exactly.
//
// An action absent from this table simply has no timed form.
const DURATION_CAP_SECONDS = {
  ON: MAX_MIST_SECONDS,
  SET_SPEED: MAX_FAN_SECONDS
}

// Find-or-create, mirrors registerSensor
router.post('/registerActuator', asyncRoute(async (req, res) => {
  const { deviceUUID, actuatorType, locationName, actuatorName, description } = req.body;

  // locationName is REQUIRED, matching registerSensor: the place an actuator
  // fills is (location, type), so without a location there is no place.
  if (!deviceUUID || !actuatorType || !locationName) {
    return res.status(400).json({
      success: false,
      message: 'deviceUUID, actuatorType and locationName are required'
    });
  }

  // The device comes first, as in registerSensor, so the device agent's
  // heartbeats from an actuator-only Pi have a device row to land on.
  const deviceID = await findOrCreate('device', 'deviceUUID', 'deviceID', deviceUUID);
  const locationID = await findOrCreate('location', 'locationName', 'locationID', locationName);

  const { hwID, groupID, outcome } = await registerInGroup(ACTUATOR, {
    deviceID,
    type: actuatorType,
    locationID,
    details: { actuatorName: actuatorName || null, actuatordescription: description || null }
  });

  res.status(200).json({
    success: true,
    actuatorID: hwID,
    groupID,
    deviceID,
    locationID,
    swapped: outcome === 'swapped'
  });

}));

// Dashboard/rule -> issue a command (ON / OFF / SET_SPEED)
router.post('/actuatorCommand', asyncRoute(async (req, res) => {
  const action = req.body.action;
  const pwmDutyPercent = toFloat(req.body.pwmDutyPercent);

  // Commands only. SYSTEM and RESPONSE rows are the Pi's, written through
  // /api/actuatorState; this route used to accept any value and so let a
  // caller forge one. Absent still means MANUAL, the dashboard's case.
  const triggerSource = req.body.triggerSource ?? 'MANUAL';

  if (!COMMAND_SOURCES.includes(triggerSource)) {
    return res.status(400).json({
      success: false,
      message: `triggerSource must be one of ${COMMAND_SOURCES.join(', ')}`
    });
  }

  // The place to command. A caller that still names the hardware (a script
  // written before V4) is mapped to the place that actuator is fitted at.
  const groupID = toInt(req.body.groupID) ??
    await currentGroupOf(ACTUATOR, toInt(req.body.actuatorID));

  if (groupID == null || !ACTUATOR_ACTIONS.includes(action)) {
    return res.status(400).json({
      success: false,
      message: `groupID required, action must be one of ${ACTUATOR_ACTIONS.join(', ')}`
    });
  }

  if (action === 'SET_SPEED' && (pwmDutyPercent == null || pwmDutyPercent < 0 || pwmDutyPercent > 100)) {
    return res.status(400).json({
      success: false,
      message: 'pwmDutyPercent (0-100) required for SET_SPEED'
    });
  }

  // How long the run should last, capped per action - see
  // DURATION_CAP_SECONDS. Clamped rather than rejected: a caller asking a
  // mister for an hour gets ten minutes, which is the safe reading.
  //
  // Absent is stored as NULL, and NULL means "no deadline" for both devices
  // now: the mister runs until an OFF arrives, the fan until an OFF or a
  // SET_SPEED of 0. A run started that way does NOT stop on its own if this
  // server or the network goes away mid-run. That is deliberate on both - see
  // RUNS WITH NO DEADLINE in mist_relay_control.py and the header of
  // fan_control.py.
  //
  // A duration that IS given is clamped here and clamped again on the Pi from
  // config.txt / config_fan.txt, and that remains the form which survives an
  // outage, because the second clamp lives on the half that still works when
  // this server disappears.
  //
  // Only a MISSING duration means no timer. A zero or a negative is a
  // malformed request, and both Pis answer it with their own MaxRun rather
  // than letting it become a run with no end.
  const cap = DURATION_CAP_SECONDS[action];
  const requestedDuration = toInt(req.body.durationSeconds);
  const durationSeconds = (cap == null || requestedDuration == null || requestedDuration <= 0)
    ? null
    : Math.min(requestedDuration, cap);

  // status column only holds ON/OFF/IDLE; SET_SPEED implies the fan is running
  const newStatus = action === 'SET_SPEED' ? 'ON' : action;

  // Optimistic: this is intent, not fact. A device that reports back via
  // /api/actuatorState overwrites it with what the hardware is really doing
  // on its next poll, and until then intent is the best answer available.
  // It lands on whichever actuator is fitted at the place now.
  //
  // affectedRows doubles as the existence check: statusUpdatedAt changes on
  // every call, so a matching row always counts as changed.
  const [updated] = await pool.execute(
    `UPDATE actuator a
     JOIN ActuatorGroup g ON g.actuatorID = a.actuatorID
     SET a.status = ?, a.statusUpdatedAt = NOW(6)
     WHERE g.groupID = ?`,
    [newStatus, groupID]
  );

  if (updated.affectedRows === 0) {
    return res.status(404).json({ success: false, message: `no actuator place ${groupID}` });
  }

  const [result] = await pool.execute(
    `INSERT INTO actuatorlog (groupID, action, pwmDutyPercent, durationSeconds, triggerSource)
     VALUES (?, ?, ?, ?, ?)`,
    [groupID, action, pwmDutyPercent, durationSeconds, triggerSource]
  );

  res.status(201).json({ success: true, actionID: result.insertId, groupID, durationSeconds });

}));

// Pi polls this to find out what it should be doing
router.get('/actuatorCommand', asyncRoute(async (req, res) => {
  const actuatorID = toInt(req.query.actuatorID);
  if (actuatorID == null) {
    return res.status(400).json({ success: false, message: 'actuatorID is required' });
  }

  // The Pi asks as its hardware; the command belongs to the place.
  const groupID = await currentGroupOf(ACTUATOR, actuatorID);
  if (groupID == null) return notFitted(res, actuatorID);

  // Latest real command. SYSTEM telemetry and RESPONSE rows are never served:
  // a RESPONSE handed back as a command would be re-executed.
  //
  // Ordered by actionID, NOT recordedAt. Insert order is the order the
  // commands were given; a clock is not. Two commands inside one moment - an
  // operator mis-clicking ON and correcting it straight away - must come back
  // newest first. For a fan a wrong order is one bad duty cycle. For a
  // latching mist relay it leaves the mister running while the dashboard
  // shows OFF.
  const [rows] = await pool.query(
    `SELECT actionID, action, pwmDutyPercent, durationSeconds, recordedAt
     FROM actuatorlog
     WHERE groupID = ? AND triggerSource IN (?)
     ORDER BY actionID DESC
     LIMIT 1`,
    [groupID, COMMAND_SOURCES]
  );

  // A device that has never been commanded is off, and stays off.
  if (rows.length === 0) {
    return res.json({
      success: true,
      actionID: null,
      action: 'OFF',
      pwmDutyPercent: 0,
      durationSeconds: null,
      serverEpochMs: Date.now()
    });
  }

  res.json({
    success: true,
    // The client applies a command once and remembers this id. Without it a
    // poll that keeps re-serving the same ON would undo the device's own
    // auto-off on the very next cycle.
    actionID: rows[0].actionID,
    action: rows[0].action,
    pwmDutyPercent: rows[0].pwmDutyPercent,
    durationSeconds: rows[0].durationSeconds,
    commandedAtMs: toEpochMs(rows[0].recordedAt),
    serverEpochMs: Date.now()
  });

}));

// ===========================================================================
// RESPONSE events: the moment the hardware actually changed
//
// The Pi stamps each change with its own corrected clock right after the
// hardware call returns, queues it on disk, and sends the queue with its state
// report until the backend answers 200. Each event becomes one actuatorlog row
// with triggerSource = 'RESPONSE' (v4Plan.md section 3.5):
//
//   { actionID | null, state: 'ON'|'OFF', pwmDutyPercent?, rpm?, pulseCount?,
//     executedAt: <epoch ms>, timeConfidence, cause }
//
// rpm and pulseCount are the fan's tach reading, taken after the change, so
// the row says what the fan did and not only what it was set to. A fan stall
// is an event too (cause STALL, rpm 0, no command), and so is it turning again
// (RECOVERED).
//
// recordedAt is the Pi's executedAt, not the time the report arrived: a report
// held back by an outage still says when the mister really switched.
// responseTo is the command it carried out; null when the Pi acted on its own
// (a timer ending, startup, shutdown). `cause` is for the Pi's own journal and
// is not stored.
//
// An event that can never be stored is dropped and logged, and the reply is
// still 200. The Pi only clears its queue on a 200, so refusing a bad event
// would have it re-sent forever and block every event queued behind it.
// ===========================================================================

// Same TIMESTAMP bounds as sensorRecord uploads (routes/sensors.js).
const TIMESTAMP_MIN_MS = Date.UTC(1970, 0, 2)
const TIMESTAMP_MAX_MS = Date.UTC(2038, 0, 18)

// More than any real outage produces for one actuator, and a bound on what one
// request can make the server do.
const MAX_EVENTS_PER_REPORT = 200

/** One event as actuatorlog values, or { fault } saying why it cannot be. */
function mapEvent(event) {
  if (event == null || typeof event !== 'object') return { fault: 'not an object' }

  const executedAt = Number(event.executedAt)
  if (!Number.isFinite(executedAt) || executedAt < TIMESTAMP_MIN_MS || executedAt > TIMESTAMP_MAX_MS) {
    return { fault: `executedAt ${JSON.stringify(event.executedAt)} is not a usable time` }
  }

  if (event.state !== 'ON' && event.state !== 'OFF') {
    return { fault: `state ${JSON.stringify(event.state)} is not ON or OFF` }
  }

  const duty = toFloat(event.pwmDutyPercent)
  if (duty != null && (duty < 0 || duty > 100)) {
    return { fault: `pwmDutyPercent ${duty} is outside 0-100` }
  }

  // A reading that is not a sensible count is stored as no reading rather than
  // refusing the event: the moment it carries is still worth keeping.
  const rpm = toInt(event.rpm)
  const pulseCount = toInt(event.pulseCount)

  return {
    // A fan reports its duty and logs as SET_SPEED, like its commands; a relay
    // has only a state.
    action: duty != null ? 'SET_SPEED' : event.state,
    duty,
    rpm: rpm != null && rpm >= 0 ? rpm : null,
    pulseCount: pulseCount != null && pulseCount >= 0 ? pulseCount : null,
    actionID: toInt(event.actionID),
    confidence: TIME_CONFIDENCE.includes(event.timeConfidence) ? event.timeConfidence : 'UNKNOWN',
    recordedAt: toSqlDateTime(executedAt)
  }
}

/** Store a report's events at `groupID`. Returns { accepted, dropped }. */
async function storeResponses(groupID, actuatorID, events) {
  const mapped = []
  let dropped = 0

  for (const event of events.slice(0, MAX_EVENTS_PER_REPORT)) {
    const m = mapEvent(event)

    if (m.fault) {
      dropped += 1
      console.warn(`actuator ${actuatorID}: RESPONSE event dropped - ${m.fault}`)
    } else {
      mapped.push(m)
    }
  }

  dropped += Math.max(0, events.length - MAX_EVENTS_PER_REPORT)

  if (mapped.length === 0) return { accepted: 0, dropped }

  // responseTo must name a COMMAND at this place. An actionID that does not -
  // one from a rebuilt database, say - is kept as an unlinked event rather
  // than failing the foreign key, which would refuse the whole report and
  // jam the Pi's queue behind it.
  const asked = [...new Set(mapped.map(m => m.actionID).filter(id => id != null))]
  const commands = new Set()

  if (asked.length) {
    const [rows] = await pool.query(
      `SELECT actionID FROM actuatorlog
       WHERE groupID = ? AND actionID IN (?) AND triggerSource IN (?)`,
      [groupID, asked, COMMAND_SOURCES]
    )
    rows.forEach(r => commands.add(Number(r.actionID)))
  }

  // The no-op update is what absorbs a re-sent event: it has the same Pi
  // timestamp, so it lands on uq_actlog_event (groupID, triggerSource,
  // recordedAt). It assigns groupID, not actionID - assigning the
  // AUTO_INCREMENT column fails a multi-row upsert with errno 1869 (see the
  // same note in routes/sensors.js).
  await pool.query(
    `INSERT INTO actuatorlog
       (groupID, action, pwmDutyPercent, pulseCount, rpm, triggerSource, responseTo,
        timeConfidence, recordedAt)
     VALUES ?
     ON DUPLICATE KEY UPDATE groupID = groupID`,
    [mapped.map(m => [
      groupID,
      m.action,
      m.duty,
      m.pulseCount,
      m.rpm,
      'RESPONSE',
      commands.has(m.actionID) ? m.actionID : null,
      m.confidence,
      m.recordedAt
    ])]
  )

  // Accepted, not "stored": a re-sent event is accepted and absorbed, and
  // affectedRows cannot tell the two apart (mysql2 counts a row the no-op
  // update matched as affected).
  return { accepted: mapped.length, dropped }
}

// Every actuator reports back here: what the hardware is actually doing, plus
// the moments it changed.
//
//   mist relay: { actuatorID, state, events? }
//   fan:        { actuatorID, state, pwmDutyPercent, events? }
//
// Both report only when they have an event to send. A fan's reading travels
// inside its events. Top-level pulseCount and rpm, which an older fan client
// still sends every 15 s, are accepted and ignored.
//
// `events` is optional, so an actuator Pi that has not been updated keeps
// working; it just writes no RESPONSE rows.
//
// This used to be two endpoints, and the split was the cause of a bug: the
// fan's endpoint only logged telemetry, so its actuator status was only ever
// the optimistic write from POST /api/actuatorCommand. A timed fan run ended on
// the Pi and the dashboard went on saying ON until somebody sent another
// command.
//
// The split existed because the fan's endpoint wrote a SET_SPEED log row on
// every call, which would have buried a relay's ON/OFF history under heartbeat
// noise. Later the fan's 15 s report wrote a SYSTEM row each time - thousands a
// day per fan, idle or not, and only the newest was ever read - so the reading
// moved onto the fan's RESPONSE rows and the fan stopped reporting when idle.
// actuatorlog is now commands and RESPONSE rows only.
async function reportActuator(req, res) {
  const actuatorID = toInt(req.body.actuatorID);
  const pwmDutyPercent = toFloat(req.body.pwmDutyPercent);
  const events = Array.isArray(req.body.events) ? req.body.events : [];
  // powerDraw and signalStrength are still accepted and ignored. Both columns
  // went in M005: the hardware has no current readback at all, and RSSI is a
  // property of the Pi's one radio rather than of each actuator on it. Older
  // fan clients keep sending them; there is no reason to 400 for that.

  // A fan client from before the merge sends duty but no state. The duty it
  // applied is exactly what state means for a fan, so derive it rather than
  // reject a Pi nobody has updated yet.
  let state = req.body.state;
  if (state == null && pwmDutyPercent != null) {
    state = pwmDutyPercent > 0 ? 'ON' : 'OFF';
  }

  if (actuatorID == null || !ACTUATOR_STATES.includes(state)) {
    return res.status(400).json({
      success: false,
      message: `actuatorID required, state must be one of ${ACTUATOR_STATES.join(', ')}`
    });
  }

  // Unlike the optimistic write in POST /api/actuatorCommand, this is the
  // device telling us what the hardware is actually doing. It is a property
  // of the hardware, so it stays on `actuator`, not on the place.
  //
  // It is NOT a heartbeat - the device agent reports liveness, once per Pi. So
  // statusUpdatedAt means "last reported", and both the relay and the fan
  // report only when something changed.
  const [result] = await pool.execute(
    'UPDATE actuator SET status = ?, statusUpdatedAt = NOW(6) WHERE actuatorID = ?',
    [state, actuatorID]
  );

  // affectedRows is a sound existence test HERE specifically because
  // statusUpdatedAt = NOW(6) changes on every call: mysql2 reports rows
  // actually CHANGED, so a matching row whose state was already correct would
  // otherwise report 0 and produce a false 404.
  //
  // Without this check, a relay reporting to an actuatorID that no longer
  // exists - normal for a few minutes after the database is rebuilt - was
  // answered success:true forever while nothing was recorded.
  if (result.affectedRows === 0) return notFitted(res, actuatorID);

  // Events are about the place. Hardware that has been swapped out has
  // nowhere to put them, and is told to register again; its events stay
  // queued on the Pi until it has a place.
  const groupID = await currentGroupOf(ACTUATOR, actuatorID);
  if (groupID == null) return notFitted(res, actuatorID);

  const responses = events.length
    ? await storeResponses(groupID, actuatorID, events)
    : { accepted: 0, dropped: 0 };

  res.status(200).json({
    success: true,
    groupID,
    // The Pi clears every event it sent once it sees a 200. These two only
    // say what became of them, for the journal.
    eventsAccepted: responses.accepted,
    eventsDropped: responses.dropped,
    serverEpochMs: Date.now()
  });
}

router.post('/actuatorState', asyncRoute(reportActuator));

// The old fan endpoint, kept so a fan Pi that has not been updated keeps
// working - reportActuator derives its state from the duty. Remove once every
// fan runs a fan_control.py that posts to /api/actuatorState.
router.post('/actuatorStatus', asyncRoute(reportActuator));

// One row per PLACE (ActuatorGroup), with the actuator fitted there now.
router.get('/actuators', asyncRoute(async (req, res) => {
  const [rows] = await pool.query(
    // Liveness comes from the actuator's DEVICE: `a.status` is what the
    // hardware is doing; `st.connectionStatus` is whether the Pi carrying it
    // is reachable.
    //
    // `ll` is the newest row the PI wrote, so the duty shown is what the fan
    // is doing, not what was last asked of it. That is a RESPONSE now, with
    // the rpm measured after the change, or a stall; SYSTEM rows are from
    // before the fan stopped sending periodic reports. lastRpm reads NULL when
    // that row has no reading (a change superseded before it was measured, a
    // shutdown), which the panel renders as no rpm rather than as an old
    // number next to a fresh duty. A command never writes these, so
    // experiments can tell the Pi's response from their own request by
    // lastPulseCount being set.
    //
    // `lc` is the newest command and `lr` the first RESPONSE that carried it
    // out. No `lr` means the command has not run, or never will (superseded)
    // - but only for a Pi that reports RESPONSEs at all. lastResponseID says
    // whether this place has ever had one: commands from before V4, or to a
    // Pi still running an older client, have none.
    `SELECT g.groupID, g.actuatorID, a.deviceID, g.locationID, loc.locationName,
            a.type, a.actuatorName, a.actuatordescription AS description,
            a.status, a.statusUpdatedAt, a.isActive,
            d.deviceUUID, d.devicename,
            st.connectionStatus,
            st.lastHeartbeat AS lastTelemetryAt,
            ll.pwmDutyPercent AS lastDutyPercent,
            ll.rpm AS lastRpm, ll.pulseCount AS lastPulseCount,
            lc.actionID AS lastCommandID, lc.action AS lastCommandAction,
            lc.recordedAt AS lastCommandAt,
            lr.recordedAt AS lastCommandRanAt,
            lr.timeConfidence AS lastCommandRanConfidence,
            (SELECT MAX(actionID) FROM actuatorlog
              WHERE groupID = g.groupID AND triggerSource = 'RESPONSE') AS lastResponseID
     FROM ActuatorGroup g
     JOIN actuator a ON a.actuatorID = g.actuatorID
     LEFT JOIN location loc ON loc.locationID = g.locationID
     LEFT JOIN device d ON d.deviceID = a.deviceID
     LEFT JOIN devicestatus st ON st.deviceID = a.deviceID
     LEFT JOIN actuatorlog ll ON ll.actionID = (
       SELECT MAX(actionID) FROM actuatorlog
       WHERE groupID = g.groupID AND triggerSource IN ('SYSTEM', 'RESPONSE')
     )
     LEFT JOIN actuatorlog lc ON lc.actionID = (
       SELECT MAX(actionID) FROM actuatorlog
       WHERE groupID = g.groupID AND triggerSource IN ('MANUAL', 'AUTOMATION')
     )
     LEFT JOIN actuatorlog lr ON lr.actionID = (
       SELECT MIN(actionID) FROM actuatorlog WHERE responseTo = lc.actionID
     )
     ORDER BY g.groupID`
  );

  res.json({
    serverEpochMs: Date.now(),
    actuators: rows.map(r => ({
      ...r,
      // A Pi whose agent has never checked in has no devicestatus row, so the
      // LEFT JOIN gives NULL. UNKNOWN is the honest reading and matches the
      // column's own default - the frontend treats anything that is not ONLINE
      // as "state unknown".
      status: r.status || 'IDLE',
      connectionStatus: r.connectionStatus || 'UNKNOWN',
      statusUpdatedAtMs: toEpochMs(r.statusUpdatedAt),
      lastCommandAtMs: toEpochMs(r.lastCommandAt),
      lastCommandRanAtMs: toEpochMs(r.lastCommandRanAt)
    }))
  });

}));

module.exports = router
