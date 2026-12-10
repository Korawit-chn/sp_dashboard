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
       WHERE g.locationID = ? AND h.type = ?
       ORDER BY g.groupID
       LIMIT 1`,
      [locationID, type]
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
 * The place this hardware is fitted at now, or null if it is not fitted
 * anywhere: swapped out, or an ID from a database that has been rebuilt.
 *
 * registerInGroup() never fits one row at two places, so there is at most one
 * answer. ORDER BY is only there to make the result deterministic if data
 * written some other way ever breaks that.
 */
async function currentGroupOf(kind, hwID) {
  if (hwID == null) return null

  const [rows] = await pool.execute(
    `SELECT groupID FROM ${kind.group} WHERE ${kind.hwId} = ? ORDER BY groupID DESC LIMIT 1`,
    [hwID]
  )

  return rows.length ? rows[0].groupID : null
}

/**
 * currentGroupOf() for several IDs at once: Map(hwID -> groupID). IDs that
 * are not fitted anywhere are absent from the map. One query, for an upload
 * batch (whose rows almost always share one sensorID).
 */
async function currentGroupsOf(kind, hwIDs) {
  const ids = [...new Set(hwIDs.filter(id => id != null).map(Number))]
  const map = new Map()

  if (ids.length === 0) return map

  const [rows] = await pool.query(
    `SELECT ${kind.hwId} AS hwID, MAX(groupID) AS groupID
     FROM ${kind.group}
     WHERE ${kind.hwId} IN (?)
     GROUP BY ${kind.hwId}`,
    [ids]
  )

  for (const r of rows) map.set(Number(r.hwID), r.groupID)
  return map
}

module.exports = { SENSOR, ACTUATOR, registerInGroup, currentGroupOf, currentGroupsOf }
