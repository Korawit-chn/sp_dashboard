// ===========================================================================
// SENSOR OFFSETS  (docs/plans/multiSensorPlan.md, Part B)
//
// A sensor that reads 0.8 degrees high gets tempOffset = -0.8, and every
// reading it sends from then on is stored corrected:
//
//     stored value = what the sensor read + its offset
//
// Applied once, when the reading is saved, so the charts, a CSV export and an
// experiment all see the same number. Readings already stored do not change.
// The offset belongs to the sensor (its UID), not to the place.
//
// The raw value is not stored. It can be worked out again: every change adds a
// line to sensor.notes with the old and new values and the time, and
// sensorRecord.recordedAt says which of them was in force when a row was saved.
// ===========================================================================
const { pool } = require('./db')

// The request and reply field, its column, and the largest correction allowed.
// The limits catch a slip of the keyboard (80 for 0.80); a sensor further off
// than this needs replacing, not correcting.
const OFFSETS = Object.freeze([
  { field: 'tempOffset',      limit: 20,  decimals: 2, label: 'temperature' },
  { field: 'humidityOffset',  limit: 50,  decimals: 2, label: 'humidity' },
  { field: 'windspeedOffset', limit: 20,  decimals: 2, label: 'wind speed' },
  { field: 'windDirOffset',   limit: 180, decimals: 0, label: 'wind direction' }
])

/**
 * Vapour pressure deficit in kPa. The SAME formula as vpd_kpa() in
 * pi/common/pi_common/vpd.py; change one and you have to change the other. The
 * Pi calculates VPD from its raw readings, so a corrected temperature or
 * humidity needs it calculated again.
 */
function vpdKpa(temperature, humidity) {
  const saturation = 0.6108 * Math.exp((17.27 * temperature) / (temperature + 237.3))
  return saturation * (1 - humidity / 100)
}

const clamp = (n, low, high) => Math.min(high, Math.max(low, n))
const round2 = n => Number(n.toFixed(2))

/**
 * A copy of an uploaded row with the sensor's offsets applied, or the row
 * itself when there is nothing to correct. Missing values stay missing.
 *
 * `offsets` is one entry of offsetsOf(), or undefined.
 */
function applyOffsets(row, offsets) {
  if (!offsets) return row

  const fixed = { ...row }

  if (offsets.tempOffset || offsets.humidityOffset) {
    fixed.temperature = round2(Number(row.temperature) + offsets.tempOffset)
    fixed.humidity = offsets.humidityOffset
      ? round2(clamp(Number(row.humidity) + offsets.humidityOffset, 0, 100))
      : row.humidity
    fixed.VPD = round2(vpdKpa(fixed.temperature, Number(fixed.humidity)))
  }

  const windspeed = row.windSpeed ?? row.windspeed
  if (offsets.windspeedOffset && windspeed != null) {
    delete fixed.windspeed
    fixed.windSpeed = round2(Math.max(0, Number(windspeed) + offsets.windspeedOffset))
  }

  if (offsets.windDirOffset && row.windDirection != null) {
    // A compass: 350 + 20 is 10.
    fixed.windDirection =
      ((Math.round(Number(row.windDirection)) + offsets.windDirOffset) % 360 + 360) % 360
  }

  return fixed
}

/** Map(sensorID -> offsets as numbers), only for sensors that have any. */
async function offsetsOf(sensorIDs) {
  const ids = [...new Set(sensorIDs.map(Number).filter(Number.isFinite))]
  const map = new Map()

  if (ids.length === 0) return map

  const [rows] = await pool.query(
    `SELECT sensorID, ${OFFSETS.map(o => o.field).join(', ')}
     FROM sensor WHERE sensorID IN (?)`,
    [ids])

  for (const r of rows) {
    const offsets = toNumbers(r)
    if (OFFSETS.some(o => offsets[o.field] !== 0)) map.set(Number(r.sensorID), offsets)
  }

  return map
}

// DECIMAL arrives from mysql2 as a string, and the columns are nullable.
function toNumbers(row) {
  return Object.fromEntries(OFFSETS.map(o => [o.field, Number(row[o.field] ?? 0)]))
}

/**
 * Read the offsets out of a request body. Returns { values } holding only the
 * fields that were sent, or { fault } saying what is wrong.
 */
function readOffsets(body) {
  const values = {}

  for (const { field, limit, decimals, label } of OFFSETS) {
    if (body[field] === undefined) continue

    const sent = body[field]
    const n = typeof sent === 'number' ? sent
      : typeof sent === 'string' && sent.trim() !== '' ? Number(sent)
      : NaN

    if (!Number.isFinite(n)) return { fault: `${label} offset must be a number` }
    if (Math.abs(n) > limit) {
      return { fault: `${label} offset must be between -${limit} and ${limit}` }
    }

    values[field] = Number(n.toFixed(decimals)) || 0   // || 0 turns -0 into 0
  }

  if (Object.keys(values).length === 0) {
    return { fault: `send at least one of ${OFFSETS.map(o => o.field).join(', ')}` }
  }

  return { values }
}

/**
 * Save new offsets for a sensor and note the change. Fields not in `values`
 * stay as they are. Returns { offsets, changed }, or null for an unknown
 * sensor.
 */
async function saveOffsets(sensorID, values) {
  const conn = await pool.getConnection()

  try {
    await conn.beginTransaction()

    // Locked, so two browsers saving at once cannot each note the same old
    // value.
    const [rows] = await conn.execute(
      `SELECT ${OFFSETS.map(o => o.field).join(', ')}
       FROM sensor WHERE sensorID = ? FOR UPDATE`,
      [sensorID])

    if (rows.length === 0) {
      await conn.rollback()
      return null
    }

    const before = toNumbers(rows[0])
    const offsets = { ...before, ...values }
    const changes = OFFSETS.filter(o => offsets[o.field] !== before[o.field])

    if (changes.length > 0) {
      const what = changes
        .map(o => `${o.field} ${before[o.field]} -> ${offsets[o.field]}`)
        .join(', ')

      // The database writes the time, in the same clock and zone as
      // sensorRecord.recordedAt, which is what it gets compared with.
      await conn.execute(
        `UPDATE sensor
         SET ${OFFSETS.map(o => `${o.field} = ?`).join(', ')},
             appliedAt = NOW(),
             notes = CONCAT_WS('\n', notes, CONCAT(NOW(6), ' ', ?))
         WHERE sensorID = ?`,
        [...OFFSETS.map(o => offsets[o.field]), what, sensorID])
    }

    await conn.commit()
    return { offsets, changed: changes.length > 0 }
  } catch (err) {
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

module.exports = { OFFSETS, applyOffsets, offsetsOf, readOffsets, saveOffsets, toNumbers }
