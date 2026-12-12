// ===========================================================================
// GROUPS - places, and the hardware currently filling them (V4).
//
// A group is a place in the real setup: "the DHT22 in Inside Dome 1", "the
// mist maker in Inside Box 1". A `sensor` / `actuator` row is a piece of
// hardware. Readings, errors and actuator logs belong to the GROUP, so when
// the hardware at a place is swapped the place keeps its ID, its history and
// its chart line, and GroupHistory / ActuatorGroupHistory say when the swap
// happened. Design: docs/plans/v4Plan.md section 3.1.
//
// Sensors and actuators work identically, so this is one module driven by
// the two table maps below. The routes do not know how groups work; they call
// registerInGroup() and currentGroupOf().
//
// THE RULES
//
//   SENSORS WITH A UID (multiSensorPlan.md) go through registerSensorByUUID().
//   The UID is in the sensor's own config file and is the whole identity: same
//   UID, same sensorID, whichever location or Pi it is on. A location can hold
//   several sensors of one type, each with its own place. A place never passes
//   from one UID to another.
//
//   Everything below is registerInGroup(): actuators, and sensors on a Pi whose
//   code is older than the UID.
//
//   A place is (location, type). A location holds one DHT22 place and one C5A
//   place at once, so the location alone cannot be the place.
//
//   Hardware is a (device, type) row that is fitted at AT MOST ONE place. A Pi
//   can carry two sensors of the same type at two places (device 12 has a
//   DHT22 in Inside Box 1 and another in Inside Dome 1), so "device + type" on
//   its own does not identify a sensor. A row is reused only while it is not
//   fitted anywhere, which keeps those two apart.
//
//   Registering at a place whose hardware is on ANOTHER device is a swap: the
//   place is pointed at the new hardware and a history row is written.
//   Registering from the device already fitted there changes nothing.
//
// WHAT SOFTWARE CANNOT SEE
//
//   Replacing the physical DHT22 on the SAME Pi looks exactly like no change,
//   so it records no swap.
//
//   Two running Pis configured for the same place will take it from each other
//   every time one of them re-registers. Each swap is logged to the console
//   with both IDs, which is how that misconfiguration shows up.
// ===========================================================================

const { pool } = require('./db')

// Table and column names are interpolated into SQL below, because MySQL takes
// no placeholder for an identifier. They come only from these two literals,
// never from a request. The spelling matches Database_v4.sql exactly: MySQL on
// Linux is case-sensitive about table names even though Windows is not.
const SENSOR = Object.freeze({
  label: 'sensor',
  hw: 'sensor',
  hwId: 'sensorID',
  group: 'SensorGroup',
  history: 'GroupHistory',
  oldCol: 'oldSensorID',
  newCol: 'newSensorID',
  // A sensor that was moved keeps its old place, marked isCurrent = 0, so its
  // readings there keep their label. Only the current one takes new readings.
  current: 'AND g.isCurrent = 1',
  // A sensor with a UID keeps its place. Only its own Pi may land on it here.
  mayTake: '(h.deviceID = ? OR h.sensorUUID IS NULL)',
  // Columns a caller may set when a new hardware row is created.
  details: []
})

const ACTUATOR = Object.freeze({
  label: 'actuator',
  hw: 'actuator',
  hwId: 'actuatorID',
  group: 'ActuatorGroup',
  history: 'ActuatorGroupHistory',
  oldCol: 'oldActuatorID',
  newCol: 'newActuatorID',
  current: '',
  mayTake: '(h.deviceID = ? OR TRUE)',
  details: ['actuatorName', 'actuatordescription']
})

/**
 * Put the hardware for (deviceID, type) at the place (locationID, type).
 *
 * Returns { hwID, groupID, outcome } where outcome is
 *   'existing'  this device's hardware was already fitted there
 *   'created'   the place is new
 *   'swapped'   the place existed with another device's hardware, now replaced
 *
 * One transaction. It locks the device row, then the location row, in that
 * order for every caller, so two registrations cannot both create the same
 * place or the same hardware, and cannot deadlock each other.
 */
async function registerInGroup(kind, { deviceID, type, locationID, details = {} }) {
  const { hw, hwId, group, history, oldCol, newCol } = kind

  const conn = await pool.getConnection()

  try {
    await conn.beginTransaction()

    await conn.execute('SELECT deviceID FROM device WHERE deviceID = ? FOR UPDATE', [deviceID])
    await conn.execute('SELECT locationID FROM location WHERE locationID = ? FOR UPDATE', [locationID])

    // The place: the group at this location whose hardware has this type.
    const [places] = await conn.execute(
      `SELECT g.groupID, g.${hwId} AS hwID, h.deviceID
       FROM ${group} g
       JOIN ${hw} h ON h.${hwId} = g.${hwId}
       WHERE g.locationID = ? AND h.type = ? ${kind.current}
         AND ${kind.mayTake}
       ORDER BY (h.deviceID = ?) DESC, g.groupID
       LIMIT 1`,
      [locationID, type, deviceID, deviceID]
    )
    const place = places[0] || null

    if (place && place.deviceID === deviceID) {
      await conn.commit()
      return { hwID: place.hwID, groupID: place.groupID, outcome: 'existing' }
    }

    // The hardware: a row of this device and type that is not fitted at any
    // place, or a new one.
    const [free] = await conn.execute(
      `SELECT h.${hwId} AS hwID
       FROM ${hw} h
       WHERE h.deviceID = ? AND h.type = ?
         AND NOT EXISTS (SELECT 1 FROM ${group} g WHERE g.${hwId} = h.${hwId})
       ORDER BY h.${hwId} DESC
       LIMIT 1`,
      [deviceID, type]
    )

    let hwID

    if (free.length) {
      hwID = free[0].hwID
    } else {
      const columns = ['deviceID', 'type', ...kind.details]
      const values = [deviceID, type, ...kind.details.map(c => details[c] ?? null)]

      const [inserted] = await conn.execute(
        `INSERT INTO ${hw} (${columns.join(', ')})
         VALUES (${columns.map(() => '?').join(', ')})`,
        values
      )
      hwID = inserted.insertId
    }

    let groupID
    let outcome

    if (!place) {
      const [inserted] = await conn.execute(
        `INSERT INTO ${group} (${hwId}, deviceID, locationID) VALUES (?, ?, ?)`,
        [hwID, deviceID, locationID]
      )
      groupID = inserted.insertId
      outcome = 'created'
    } else {
      groupID = place.groupID
      outcome = 'swapped'

      await conn.execute(
        `UPDATE ${group} SET ${hwId} = ?, deviceID = ? WHERE groupID = ?`,
        [hwID, deviceID, groupID]
      )
      await conn.execute(
        `INSERT INTO ${history} (groupID, ${oldCol}, ${newCol}) VALUES (?, ?, ?)`,
        [groupID, place.hwID, hwID]
      )
    }

    await conn.commit()

    if (outcome === 'swapped') {
      console.warn(`${group} ${groupID}: ${kind.label} ${place.hwID} (device ${place.deviceID}) ` +
                   `replaced by ${kind.label} ${hwID} (device ${deviceID})`)
    }

    return { hwID, groupID, outcome }
  } catch (err) {
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

/**
 * Register a sensor by its UID. Returns { hwID, groupID, outcome }, where
 * outcome is
 *   'existing'  known UID, same place as before
 *   'adopted'   new UID, given to this Pi's sensor here that had none yet
 *   'moved'     known UID at another location: same sensorID, that location's
 *               own place (a new one, or the one it had there before)
 *   'created'   a new sensor at a new place
 * or { refused: message } when the UID may not be used here. Nothing is
 * written in that case.
 *
 * `busySeconds`: a UID last seen on ANOTHER Pi is taken over only if its place
 * has stored nothing for that long. A config file copied to a second Pi looks
 * exactly like a replaced Pi, except that the first one is still sending.
 */
async function registerSensorByUUID({ deviceID, type, locationID, sensorUUID, busySeconds }) {
  const conn = await pool.getConnection()

  try {
    await conn.beginTransaction()

    // Same lock order as registerInGroup().
    await conn.execute('SELECT deviceID FROM device WHERE deviceID = ? FOR UPDATE', [deviceID])
    await conn.execute('SELECT locationID FROM location WHERE locationID = ? FOR UPDATE', [locationID])

    const [known] = await conn.execute(
      'SELECT sensorID FROM sensor WHERE sensorUUID = ?', [sensorUUID])

    const result = known.length
      ? await placeKnownSensor(conn, known[0].sensorID, { deviceID, type, locationID, busySeconds })
      : await addSensor(conn, { deviceID, type, locationID, sensorUUID })

    if (result.refused) await conn.rollback()
    else await conn.commit()

    if (result.outcome === 'moved' || result.outcome === 'adopted') {
      console.log(`sensor ${result.hwID} ${result.outcome}: place ${result.groupID}, ` +
                  `device ${deviceID}`)
    }

    return result
  } catch (err) {
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

async function placeKnownSensor(conn, sensorID, { deviceID, type, locationID, busySeconds }) {
  // Locked by primary key: two Pis holding the same UID hold different device
  // and location locks, so this row is what they queue on.
  const [[sensor]] = await conn.execute(
    'SELECT deviceID, type FROM sensor WHERE sensorID = ? FOR UPDATE', [sensorID])

  if (sensor.type.toLowerCase() !== String(type).toLowerCase()) {
    return { refused: `this UID belongs to a ${sensor.type}, not a ${type}. ` +
                      'Delete the UID line from this config file to register a new sensor' }
  }

  if (sensor.deviceID !== deviceID) {
    const [recent] = await conn.execute(
      `SELECT TIMESTAMPDIFF(SECOND, r.recordedAt, NOW(6)) AS age
       FROM SensorGroup g
       JOIN sensorRecord r ON r.groupID = g.groupID
       WHERE g.sensorID = ? AND g.isCurrent = 1
       ORDER BY r.datetime DESC
       LIMIT 1`,
      [sensorID])

    if (recent.length && recent[0].age < busySeconds) {
      return { refused: 'this UID is in use by a sensor on another Pi. For an extra sensor, ' +
                        'delete the UID line from this config file. If this Pi replaces that ' +
                        'one, it takes over by itself once the other has stopped sending for ' +
                        `${Math.ceil(busySeconds / 60)} minutes` }
    }

    await conn.execute('UPDATE sensor SET deviceID = ? WHERE sensorID = ?', [deviceID, sensorID])
    // Its old places too, or deleting the old Pi would delete their readings.
    await conn.execute('UPDATE SensorGroup SET deviceID = ? WHERE sensorID = ?', [deviceID, sensorID])
  }

  const [here] = await conn.execute(
    `SELECT groupID, isCurrent FROM SensorGroup
     WHERE sensorID = ? AND locationID = ?
     ORDER BY groupID LIMIT 1`,
    [sensorID, locationID])

  if (here.length && here[0].isCurrent) {
    return { hwID: sensorID, groupID: here[0].groupID, outcome: 'existing' }
  }

  await conn.execute('UPDATE SensorGroup SET isCurrent = 0 WHERE sensorID = ?', [sensorID])

  let groupID

  if (here.length) {
    groupID = here[0].groupID
    await conn.execute('UPDATE SensorGroup SET isCurrent = 1 WHERE groupID = ?', [groupID])
  } else {
    groupID = await insertPlace(conn, sensorID, deviceID, locationID)
  }

  return { hwID: sensorID, groupID, outcome: 'moved' }
}

async function addSensor(conn, { deviceID, type, locationID, sensorUUID }) {
  // A sensor this Pi registered here before UIDs existed keeps its IDs.
  const [unnamed] = await conn.execute(
    `SELECT s.sensorID, g.groupID
     FROM SensorGroup g
     JOIN sensor s ON s.sensorID = g.sensorID
     WHERE g.locationID = ? AND g.isCurrent = 1
       AND s.deviceID = ? AND s.type = ? AND s.sensorUUID IS NULL
     ORDER BY g.groupID LIMIT 1`,
    [locationID, deviceID, type])

  if (unnamed.length) {
    const { sensorID, groupID } = unnamed[0]
    await conn.execute('UPDATE sensor SET sensorUUID = ? WHERE sensorID = ?', [sensorUUID, sensorID])
    return { hwID: sensorID, groupID, outcome: 'adopted' }
  }

  const [inserted] = await conn.execute(
    'INSERT INTO sensor (sensorUUID, deviceID, type) VALUES (?, ?, ?)',
    [sensorUUID, deviceID, type])

  const groupID = await insertPlace(conn, inserted.insertId, deviceID, locationID)
  return { hwID: inserted.insertId, groupID, outcome: 'created' }
}

async function insertPlace(conn, sensorID, deviceID, locationID) {
  const [inserted] = await conn.execute(
    'INSERT INTO SensorGroup (sensorID, deviceID, locationID) VALUES (?, ?, ?)',
    [sensorID, deviceID, locationID])
  return inserted.insertId
}

/**
 * The place this hardware is fitted at now, or null if it is not fitted
 * anywhere: swapped out, or an ID from a database that has been rebuilt.
 *
 * No row is ever fitted at two places at once (a moved sensor's old places are
 * not current), so there is at most one answer. ORDER BY is only there to make the result deterministic if data
 * written some other way ever breaks that.
 */
async function currentGroupOf(kind, hwID) {
  if (hwID == null) return null

  const [rows] = await pool.execute(
    `SELECT g.groupID FROM ${kind.group} g
     WHERE g.${kind.hwId} = ? ${kind.current}
     ORDER BY g.groupID DESC LIMIT 1`,
    [hwID]
  )

  return rows.length ? rows[0].groupID : null
}

/**
 * currentGroupOf() for several IDs at once: Map(hwID -> groupID). IDs that
 * are not fitted anywhere are absent from the map. One query, for an upload
 * batch (whose rows almost always share one sensorID).
 *
 * With `deviceUUID`, IDs that now belong to another Pi are absent as well. A
 * Pi that was cut off while another one took over its sensor still holds the
 * old sensorID, and would otherwise mix its readings into the new one's.
 */
async function currentGroupsOf(kind, hwIDs, deviceUUID = null) {
  const ids = [...new Set(hwIDs.filter(id => id != null).map(Number))]
  const map = new Map()

  if (ids.length === 0) return map

  const [rows] = await pool.query(
    `SELECT g.${kind.hwId} AS hwID, MAX(g.groupID) AS groupID
     FROM ${kind.group} g
     ${deviceUUID ? 'JOIN device d ON d.deviceID = g.deviceID AND d.deviceUUID = ?' : ''}
     WHERE g.${kind.hwId} IN (?) ${kind.current}
     GROUP BY g.${kind.hwId}`,
    deviceUUID ? [deviceUUID, ids] : [ids]
  )

  for (const r of rows) map.set(Number(r.hwID), r.groupID)
  return map
}

module.exports = {
  SENSOR,
  ACTUATOR,
  registerInGroup,
  registerSensorByUUID,
  currentGroupOf,
  currentGroupsOf
}
