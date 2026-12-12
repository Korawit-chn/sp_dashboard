// ===========================================================================
// DEVICE ON/OFF TRACKING  (timeSyncPlan.md §6b)
// ===========================================================================

const express = require('express')
const router = express.Router()

const { pool } = require('../db')
const { toEpochMs, toInt, findOrCreate, asyncRoute } = require('../helpers')
const { OFFLINE_AFTER_MS, STARTUP_GRACE_MS, SERVER_STARTED_AT } = require('../config')
const {
  markSeen,
  resolveDeviceID,
  resolveDeviceIDByUUID,
  logDeviceEvent,
  closeSession
} = require('../deviceState')

// device.devicename and location.locationName are both VARCHAR(100).
const MAX_NAME_LENGTH = 100

/** A trimmed, non-empty string, or null. */
function toName(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

// The device agent saying where the Pi ITSELF sits, from config_device.txt.
//
//   { deviceUUID, locationName, deviceName? }
//
// Not where its sensors and actuators are: those register their own location,
// and one Pi can serve several places. So this writes device.locationID and
// never touches a SensorGroup or an ActuatorGroup.
//
// Creates the device row for a new Pi and the location if the name is new, the
// same find-or-create the sensor and actuator clients use. Safe to repeat: the
// agent sends it once per start, and a changed location simply overwrites.
//
// deviceName is optional, and leaving it out keeps the name already stored, so
// a name typed into the database by hand survives a Pi that does not send one.
router.post('/registerDevice', asyncRoute(async (req, res) => {
  const deviceUUID = toName(req.body.deviceUUID)
  const locationName = toName(req.body.locationName)
  const deviceName = toName(req.body.deviceName)

  if (!deviceUUID || !locationName) {
    return res.status(400).json({
      success: false,
      message: 'deviceUUID and locationName are required'
    })
  }

  // Checked here because MySQL would refuse the row and answer a 500, which
  // says nothing about which line of the config file is wrong.
  if (deviceUUID.length > 36 || locationName.length > MAX_NAME_LENGTH ||
      (deviceName && deviceName.length > MAX_NAME_LENGTH)) {
    return res.status(400).json({
      success: false,
      message: `locationName and deviceName can be at most ${MAX_NAME_LENGTH} characters, deviceUUID 36`
    })
  }

  const deviceID = await findOrCreate('device', 'deviceUUID', 'deviceID', deviceUUID)
  const locationID = await findOrCreate('location', 'locationName', 'locationID', locationName)

  await pool.execute(
    'UPDATE device SET locationID = ?, devicename = COALESCE(?, devicename) WHERE deviceID = ?',
    [locationID, deviceName, deviceID]
  )

  res.json({ success: true, deviceID, locationID })
}))

// The device agent's heartbeat.
//
// Keyed on deviceUUID, not sensorID: a Pi is one box with one identity, and the
// agent knows nothing about what sensors or actuators are attached to it. That
// is also what lets an actuator-only Pi be tracked at all - it has no sensorID
// to report.
//
// sensorID is still accepted so an older client keeps working during a rollout.
router.post('/heartbeat', asyncRoute(async (req, res) => {
  const deviceUUID = req.body.deviceUUID || null;
  const sensorID = toInt(req.body.sensorID);

  if (!deviceUUID && sensorID == null) {
    return res.status(400).json({ success: false, message: 'deviceUUID is required' });
  }

  // UUID first: it is the identity the agent owns.
  const deviceID = deviceUUID
    ? await resolveDeviceIDByUUID(deviceUUID)
    : await resolveDeviceID(sensorID);

  const tracked = await markSeen(deviceID, {
    bootID: req.body.bootID || null,
    uptimeSeconds: req.body.uptimeSeconds,
    source: 'HEARTBEAT',
    detail: req.body.detail || null,
    offsetMs: req.body.offsetMs,
    rttMs: req.body.rttMs
  });

  if (!tracked) {
    // Not an error, and not something to fix by creating the row here. An
    // agent with no location in config_device.txt does not register, and waits
    // for the sensor or actuator client on the same Pi to do it, which happens
    // within one maintenance cycle.
    console.warn(
      `heartbeat from unregistered device ${deviceUUID || `sensor ${sensorID}`} ` +
      `- waiting for it to register`
    );
  }

  res.json({
    success: true,
    // false means this device is not registered here yet. The agent keeps
    // retrying; nothing else needs to happen.
    tracked: !!tracked,
    serverEpochMs: Date.now(),
    offlineAfterSeconds: Math.round(OFFLINE_AFTER_MS / 1000)
  });

}));

/** Clean-shutdown hook. Only reachable on a graceful stop with the network up,
 *  so it supplements the watchdog inference rather than replacing it. */
router.post('/deviceEvent', asyncRoute(async (req, res) => {
  const deviceUUID = req.body.deviceUUID || null;
  const sensorID = toInt(req.body.sensorID);
  const eventType = req.body.eventType;

  if (!['SHUTDOWN', 'BOOT', 'ONLINE', 'OFFLINE'].includes(eventType)) {
    return res.status(400).json({ success: false, message: 'unsupported eventType' });
  }

  const occurredAtMs = toInt(req.body.occurredAtMs) ?? Date.now();

  // Same identity rule as /heartbeat: UUID if given, sensorID otherwise.
  const deviceID = deviceUUID
    ? await resolveDeviceIDByUUID(deviceUUID)
    : await resolveDeviceID(sensorID);

  // /heartbeat already answers this case with tracked:false and writes nothing.
  // This route inserted the event anyway, with deviceID NULL - a row that
  // belongs to no device, cannot be found through GET /api/deviceEvents?deviceID=,
  // and quietly accumulates every time an unregistered Pi shuts down. The two
  // routes resolve identity by the same rule, so they should agree on what to
  // do when it fails.
  if (deviceID == null) {
    return res.status(404).json({
      success: false,
      message: 'unknown device - register a sensor or actuator on it first'
    });
  }

  const eventID = await logDeviceEvent({
    deviceID,
    eventType,
    occurredAtMs,
    bootID: req.body.bootID || null,
    source: eventType === 'SHUTDOWN' ? 'SHUTDOWN_HOOK' : 'HEARTBEAT',
    detail: req.body.detail || null
  });

  if (eventType === 'SHUTDOWN' && deviceID != null) {
    await pool.execute(
      `UPDATE devicestatus SET connectionStatus = 'OFFLINE' WHERE deviceID = ?`,
      [deviceID]
    );
    // A clean stop is the one case where the end time is exact rather than
    // inferred, so it is recorded as such.
    await closeSession(deviceID, occurredAtMs, 'SHUTDOWN', 'SHUTDOWN_HOOK');
  }

  res.status(201).json({ success: true, eventID, deviceID });

}));

router.get('/devices', asyncRoute(async (req, res) => {
  // One row per DEVICE, not per sensor: a power cut takes out the whole Pi,
  // so reporting per sensor would show one outage twice on a Pi hosting two.
  //
  // locationName is where the Pi itself sits (POST /registerDevice), NULL
  // until its agent sends one. Each sensor below has its own.
  const [rows] = await pool.query(
    `SELECT dev.deviceID,
            dev.deviceUUID,
            dev.devicename,
            dev.description,
            dev.locationID,
            loc.locationName,
            st.connectionStatus,
            st.lastHeartbeat,
            st.bootID,
            st.bootAt,
            st.lastSyncAt,
            st.lastSyncOffsetMs,
            st.lastSyncRttMs,
            TIMESTAMPDIFF(SECOND, st.lastHeartbeat, NOW(6)) AS secondsSinceLastSeen
     FROM device dev
     LEFT JOIN devicestatus st ON st.deviceID = dev.deviceID
     LEFT JOIN location loc ON loc.locationID = dev.locationID
     ORDER BY dev.deviceID`
  );

  // The sensors each Pi has fitted at a place right now. A sensor that was
  // swapped out stays in the database but is no longer on any Pi's list.
  const [sensors] = await pool.query(
    `SELECT s.sensorID, s.sensorUUID, s.deviceID, s.sensorDescription,
            s.type AS sensorType, g.groupID, loc.locationName
     FROM sensor s
     JOIN SensorGroup g ON g.sensorID = s.sensorID AND g.isCurrent = 1
     LEFT JOIN location loc ON loc.locationID = g.locationID
     ORDER BY s.sensorID`
  );

  const sensorsByDevice = new Map();
  for (const s of sensors) {
    if (!sensorsByDevice.has(s.deviceID)) sensorsByDevice.set(s.deviceID, []);
    sensorsByDevice.get(s.deviceID).push({
      sensorID: s.sensorID,
      sensorUUID: s.sensorUUID,
      groupID: s.groupID,
      sensorType: s.sensorType,
      locationName: s.locationName,
      sensorDescription: s.sensorDescription
    });
  }

  res.json({
    serverEpochMs: Date.now(),
    offlineAfterSeconds: Math.round(OFFLINE_AFTER_MS / 1000),
    // Tells the dashboard that "everything offline" right now may just mean
    // the backend restarted a moment ago.
    inStartupGrace: Date.now() - SERVER_STARTED_AT < STARTUP_GRACE_MS,
    devices: rows.map(r => ({
      ...r,
      connectionStatus: r.connectionStatus || 'UNKNOWN',
      isOnline: r.connectionStatus === 'ONLINE',
      lastSeenMs: toEpochMs(r.lastHeartbeat),
      bootAtMs: toEpochMs(r.bootAt),
      lastSyncAtMs: toEpochMs(r.lastSyncAt),
      sensors: sensorsByDevice.get(r.deviceID) || []
    }))
  });

}));

router.get('/deviceEvents', asyncRoute(async (req, res) => {
  // Clamped at BOTH ends. Only the ceiling was capped, so ?limit=-5 reached
  // MySQL as `LIMIT -5` and came back as a 500 syntax error.
  const limit = Math.min(Math.max(toInt(req.query.limit) ?? 100, 1), 1000);
  const hours = toInt(req.query.hours);

  // Accepts either key. A caller holding a sensorID still gets that sensor's
  // Pi, since events are recorded per device.
  const deviceID = toInt(req.query.deviceID) ??
    await resolveDeviceID(toInt(req.query.sensorID));

  let query = `
    SELECT e.eventID, e.deviceID, e.eventType, e.occurredAt, e.detectedAt,
           e.bootID, e.source, e.detail,
           dev.deviceUUID, dev.devicename
    FROM deviceevent e
    LEFT JOIN device dev ON dev.deviceID = e.deviceID
    WHERE 1=1
  `;
  const params = [];

  if (deviceID != null) {
    query += ' AND e.deviceID = ?';
    params.push(deviceID);
  }

  if (hours != null) {
    query += ' AND e.occurredAt >= NOW(6) - INTERVAL ? HOUR';
    params.push(hours);
  }

  query += ' ORDER BY e.occurredAt DESC LIMIT ?';
  params.push(limit);

  const [rows] = await pool.query(query, params);

  res.json(rows.map(r => ({
    ...r,
    occurredAtMs: toEpochMs(r.occurredAt),
    detectedAtMs: toEpochMs(r.detectedAt)
  })));

}));

module.exports = router
