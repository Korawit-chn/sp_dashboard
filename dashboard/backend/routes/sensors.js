// ===========================================================================
// SENSORS - registration, readings in, readings out, error log.
// ===========================================================================

const express = require('express')
const router = express.Router()

const { pool } = require('../db')
const { toSqlDateTime, toEpochMs, toInt, toFittingInt, findOrCreate, asyncRoute } = require('../helpers')
const {
  SENSOR, registerInGroup, registerSensorByUUID, currentGroupOf, currentGroupsOf
} = require('../groups')
const {
  OFFSETS, applyOffsets, offsetsOf, readOffsets, saveOffsets, toNumbers
} = require('../offsets')
const {
  TIME_CONFIDENCE,
  MAX_BATCH_ROWS,
  DEFAULT_LOG_HOURS,
  MAX_LOG_HOURS,
  DEFAULT_SEND_SECONDS,
  SENSOR_BUSY_SECONDS
} = require('../config')

const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** How long a sensor must be silent before another Pi may take its UID. */
async function busySeconds() {
  const [rows] = await pool.query(
    'SELECT sendSeconds FROM samplingconfig ORDER BY configID DESC LIMIT 1')
  return Math.max(SENSOR_BUSY_SECONDS, 2 * (rows[0]?.sendSeconds ?? DEFAULT_SEND_SECONDS))
}

// The answer to an upload carrying a sensorID that is not fitted at any place:
// swapped out, or from a database that has since been rebuilt. 409 is
// load-bearing. client.py treats any other non-200 as "retry these same rows
// unchanged", which would jam its queue for good; a 409 makes it drop the
// stale ID, register again and re-send the cached rows under the new one.
// Same reply the foreign-key handler in server.js gives.
function unknownSensor(res, sensorID) {
  console.warn(`upload from sensorID ${sensorID}, which is not fitted at any place`)

  return res.status(409).json({
    success: false,
    message: 'unknown sensorID or actuatorID - re-register and retry',
    error: 'unknown reference'
  })
}

router.post('/registerSensor', asyncRoute(async (req, res) => {
  const {
    deviceUUID,
    sensorType,
    locationName,
    sensorUUID
  } = req.body;

  // Validate input
  if (!deviceUUID || !sensorType || !locationName) {
    return res.status(400).json({
      success: false,
      message: 'deviceUUID, sensorType and locationName are required'
    });
  }

  if (sensorUUID != null && !UUID_PATTERN.test(String(sensorUUID))) {
    return res.status(400).json({
      success: false,
      message: `sensorUUID is not a valid UID (${JSON.stringify(sensorUUID)})`
    });
  }

  // device and location are find-or-create by a unique name, as an upsert so
  // two sensors on one Pi registering at the same instant cannot race.
  const deviceID   = await findOrCreate('device', 'deviceUUID', 'deviceID', deviceUUID);
  const locationID = await findOrCreate('location', 'locationName', 'locationID', locationName);

  // The hardware and the place it fills - see groups.js. The Pi keeps
  // receiving its sensorID and stamping it on uploads; the backend maps it to
  // the place. A Pi with older code sends no UID and is matched by Pi, type and
  // location instead.
  const { hwID, groupID, outcome, refused } = sensorUUID == null
    ? await registerInGroup(SENSOR, { deviceID, type: sensorType, locationID })
    : await registerSensorByUUID({
        deviceID,
        type: sensorType,
        locationID,
        sensorUUID: String(sensorUUID).toLowerCase(),
        busySeconds: await busySeconds()
      });

  // 409: the Pi prints the message, keeps its readings and asks again.
  if (refused) {
    console.warn(`registerSensor refused for device ${deviceID}: ${refused}`);
    return res.status(409).json({ success: false, message: refused });
  }

  const existing = outcome === 'existing' || outcome === 'adopted';

  return res.status(existing ? 200 : 201).json({
    success: true,
    sensorID: hwID,
    groupID,
    deviceID,
    existing,
    swapped: outcome === 'swapped',
    moved: outcome === 'moved'
  });

}));

// The sensors fitted at a place now, with their offsets. `limits` is what
// POST /sensorOffset accepts, so the dashboard carries no copy of it.
router.get('/sensors', asyncRoute(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT s.sensorID, s.sensorUUID, s.deviceID, s.type AS sensorType,
            g.groupID, loc.locationName, s.appliedAt, s.notes,
            ${OFFSETS.map(o => `s.${o.field}`).join(', ')}
     FROM sensor s
     JOIN SensorGroup g ON g.sensorID = s.sensorID AND g.isCurrent = 1
     LEFT JOIN location loc ON loc.locationID = g.locationID
     ORDER BY g.groupID`)

  res.json({
    limits: Object.fromEntries(OFFSETS.map(o => [o.field, o.limit])),
    sensors: rows.map(({ appliedAt, ...r }) => ({
      ...r,
      ...toNumbers(r),
      offsetAppliedAtMs: toEpochMs(appliedAt)
    }))
  })
}))

router.post('/sensorOffset', asyncRoute(async (req, res) => {
  const sensorID = toInt(req.body.sensorID)
  const { values, fault } = readOffsets(req.body)

  if (sensorID == null || fault) {
    return res.status(400).json({ success: false, message: fault || 'sensorID is required' })
  }

  const saved = await saveOffsets(sensorID, values)

  if (!saved) {
    return res.status(404).json({ success: false, message: `no sensor ${sensorID}` })
  }

  res.json({ success: true, sensorID, changed: saved.changed, ...saved.offsets })
}))

// Readings for a time window, one series per PLACE (groupID). A place keeps
// its groupID when its sensor is swapped, so its chart line does not break.
// sensorID / sensorType / sensorDescription are the hardware fitted there now.
router.get('/logs', asyncRoute(async (req, res) => {
  const { start, end, instrumentation } = req.query

  // Opt-in: the default 6-hour window is ~17k rows, and serialising five extra
  // fields per row for every dashboard refresh is not free on this server.
  const extraColumns = instrumentation === '1' || instrumentation === 'true'
    ? `,
           l.timeConfidence,
           l.readLatencyMs,
           l.tickJitterMs,
           l.queueDelayMs,
           l.recordedAt,
           TIMESTAMPDIFF(MICROSECOND, l.datetime, l.recordedAt) AS endToEndUs`
    : ''

  let query = `
    SELECT l.groupID,
           s.sensorID,
           s.sensorDescription,
           s.type AS sensorType,
           loc.locationName,
           l.datetime,
           l.temperature,
           l.humidity,
           l.windspeed,
           l.windDirection,
           l.VPD${extraColumns}
    FROM sensorRecord l
    JOIN SensorGroup g ON g.groupID = l.groupID
    JOIN sensor s ON s.sensorID = g.sensorID
    LEFT JOIN location loc ON loc.locationID = g.locationID
    WHERE 1=1
  `
  const params = []

  // start and end are INDEPENDENT.
  //
  // This used to require both (if (start && end)), so a request carrying only
  // start fell through to the hours branch and answered a different question
  // entirely. wind3.js's "From time -> Now" sends exactly that, so choosing a
  // start time returned the last 6 hours instead - with a 200 and nothing to
  // indicate the window had been ignored.
  if (start || end) {
    // "everything before X" is unbounded, and is not a question the dashboard
    // asks. Rejecting it keeps every path through this route bounded.
    if (!start) {
      return res.status(400).json({ message: 'start is required when end is given' })
    }

    const from = new Date(start)
    const to = end ? new Date(end) : new Date()

    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      return res.status(400).json({ message: 'start and end must be valid datetimes' })
    }

    // An explicit range is deliberate, but still bounded - the same ceiling
    // applies however the window was expressed.
    if ((to - from) / 3600000 > MAX_LOG_HOURS) {
      return res.status(400).json({
        message: `range must not exceed ${MAX_LOG_HOURS} hours`
      })
    }

    query += ` AND l.datetime >= ?`
    params.push(start)

    if (end) {
      query += ` AND l.datetime <= ?`
      params.push(end)
    }
  } else {
    const hours = req.query.hours === undefined
      ? DEFAULT_LOG_HOURS
      : Number(req.query.hours)

    // Unvalidated, 'abc' became INTERVAL 0 HOUR and returned [] with a 200 -
    // a typo and a dead sensor looked identical on the chart.
    if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_LOG_HOURS) {
      return res.status(400).json({
        message: `hours must be a number greater than 0 and at most ${MAX_LOG_HOURS}`
      })
    }

    query += ` AND l.datetime >= NOW() - INTERVAL ? HOUR`
    params.push(hours)
  }

  query += ` ORDER BY l.datetime`

  const [rows] = await pool.query(query, params)
  res.json(rows)
}))

router.post('/ErrorLog', asyncRoute(async (req, res) => {
  const { sensorID, errorType, errorMessage, severity } = req.body;

  if (!errorMessage) {
    return res.status(400).json({ message: 'Error message is required' });
  }

  // createdAt is server insert time. A read failure on an offline Pi is only
  // reported once the network returns, so a 2am fault would otherwise be
  // stamped 8am - occurredAt carries the device's own time instead.
  const occurredAtMs = toInt(req.body.occurredAtMs);
  const confidence = TIME_CONFIDENCE.includes(req.body.timeConfidence)
    ? req.body.timeConfidence
    : 'UNKNOWN';

  // The Pi names its sensor; the error belongs to the place it is fitted at.
  // A sensor fitted nowhere still gets its error recorded, unlinked, with the
  // ID kept in the text so it can be traced.
  const groupID = await currentGroupOf(SENSOR, toInt(sensorID));
  const message = groupID == null && sensorID != null
    ? `${errorMessage} (from unknown sensorID ${sensorID})`
    : errorMessage;

  const sql = `
    INSERT INTO errorlog
      (groupID, errorType, errorMessage, severity, occurredAt, timeConfidence)
    VALUES (?, ?, ?, ?, ?, ?)
  `;

  const [result] = await pool.execute(sql, [
    groupID,
    errorType || 'UNKNOWN',
    message,
    severity || 'LOW',
    occurredAtMs == null ? null : toSqlDateTime(occurredAtMs),
    confidence
  ]);

  res.status(200).json({
    success: true,
    errorID: result.insertId
  });

}));


// ===========================================================================
// SENSOR RECORD INSERTS
//
// One shared column list for the single-row and batch routes so the
// instrumentation fields (timeSyncPlan.md §5) cannot drift between them.
//
// The Pi sends its sensorID. The FIRST column is the place that sensor is
// fitted at, looked up once per request (see withGroup()), so the Pi needed no
// change for V4.
// ===========================================================================

const SENSORLOG_COLUMNS = [
  'groupID', 'datetime', 'temperature', 'humidity', 'windspeed', 'windDirection', 'VPD',
  'timeConfidence', 'readLatencyMs', 'tickJitterMs', 'queueDelayMs', 'syncRttMs'
];

const SENSORLOG_PLACEHOLDERS = `(${SENSORLOG_COLUMNS.map(() => '?').join(', ')})`;

const SENSORLOG_INSERT_PREFIX =
  `INSERT INTO sensorRecord (${SENSORLOG_COLUMNS.join(', ')}) VALUES `;

// Ticks are deterministic, so UNIQUE (groupID, datetime) makes upload retries
// exactly-once. This no-op update is what keeps that from throwing: the Pi's
// flush loop only advances a row on a 200 and stops on anything else, so a 500
// here would wedge that Pi's entire queue behind one duplicate - forever.
//
// The no-op is on groupID, NOT on recordID. Assigning to the AUTO_INCREMENT
// column here makes MySQL reject the whole statement with errno 1869,
// ER_AUTO_INCREMENT_CONFLICT ("Auto-increment value in UPDATE conflicts with
// internally generated values") as soon as the insert carries more than one
// row - so the single-row routes worked and every batch failed.
const SENSORLOG_INSERT_SUFFIX = ' ON DUPLICATE KEY UPDATE groupID = groupID';

/** mapSensorLogRow() values, with the row's sensorID replaced by its place. */
function withGroup(values, groupID) {
  return [groupID, ...values.slice(1)];
}

// Bounds taken straight from the sensorRecord column types. A value outside them
// is rejected by MySQL under STRICT_TRANS_TABLES (confirmed in sql_mode on the
// 8.0.45 server), and because a batch is ONE multi-row INSERT, a single bad
// value takes all 500 rows of that statement with it.
//
// That is not merely a lost batch. client.py only retires rows on a 200, so the
// failure returns a 500, the Pi retries the SAME rows next cycle, gets the same
// 500, and that queue never drains again - the identical trap the errno
// 1452/1216 handler in server.js was written for. Checking here is what keeps
// one corrupt reading a one-row loss instead of a dead sensor.
//
// A corrupt C5A frame is the concrete case: C5A.py builds a reading as
// int.from_bytes(data[6:8]) * 0.1, so a mangled frame yields up to 6553.5 -
// fine as a number, impossible as DECIMAL(5,2).
const DECIMAL_5_2_MAX = 999.99;    // temperature, humidity, windspeed
const DECIMAL_6_2_MAX = 9999.99;   // VPD
const INT_MAX = 2147483647;        // windDirection

// TIMESTAMP spans 1970-01-01 .. 2038-01-19 and the column is stored in the
// server's timezone. A day of slack at each end means a legitimate reading near
// the boundary cannot be thrown out by a timezone offset, while the values this
// is aimed at - epoch 0 from a Pi that never got a clock, or a garbage
// far-future date - are still caught.
const TIMESTAMP_MIN_MS = Date.UTC(1970, 0, 2);
const TIMESTAMP_MAX_MS = Date.UTC(2038, 0, 18);

/** A description of why `value` cannot be stored, or null if it can. */
function numberFault(name, value, limit) {
  if (value == null) return null;   // the column is nullable; absent is fine

  const n = Number(value);

  // NaN and Infinity arrive as non-finite: vpd_kpa() on a corrupt frame is how
  // this shows up, since es grows exponentially with temperature.
  if (!Number.isFinite(n)) {
    return `${name} is not a finite number (${JSON.stringify(value)})`;
  }

  if (Math.abs(n) > limit) {
    return `${name} ${n} out of range for the column (max ${limit})`;
  }

  return null;
}

function datetimeFault(time) {
  const ms = toEpochMs(time);

  if (ms == null) return `time is not a date (${JSON.stringify(time)})`;

  if (ms < TIMESTAMP_MIN_MS || ms > TIMESTAMP_MAX_MS) {
    return `time ${JSON.stringify(time)} is outside the TIMESTAMP range`;
  }

  return null;
}

/**
 * Maps a request body row onto SENSORLOG_COLUMNS.
 *
 * Returns `{ values }` for a row that can be stored, or `{ fault }` naming the
 * first thing wrong with it. The fault text goes into errorlog, so it has to
 * say which field and what the value was - "invalid row", read six hours
 * later, does not tell you which sensor is misbehaving.
 */
function mapSensorLogRow(row) {
  const { sensorID, temperature, humidity, VPD, time } = row;

  if (sensorID == null || temperature == null || humidity == null ||
      VPD == null || time == null) {
    return { fault: 'missing sensorID, temperature, humidity, VPD or time' };
  }

  const windspeed = row.windSpeed ?? row.windspeed ?? null;

  const fault =
    datetimeFault(time) ||
    numberFault('temperature', temperature, DECIMAL_5_2_MAX) ||
    numberFault('humidity', humidity, DECIMAL_5_2_MAX) ||
    numberFault('VPD', VPD, DECIMAL_6_2_MAX) ||
    numberFault('windspeed', windspeed, DECIMAL_5_2_MAX) ||
    numberFault('windDirection', row.windDirection, INT_MAX);

  if (fault) return { fault };

  const confidence = TIME_CONFIDENCE.includes(row.timeConfidence)
    ? row.timeConfidence
    : 'UNKNOWN';

  return {
    values: [
      sensorID,
      time,
      temperature,
      humidity,
      windspeed,
      row.windDirection ?? null,
      VPD,
      confidence,
      toFittingInt(row.readLatencyMs),
      toFittingInt(row.tickJitterMs),
      toFittingInt(row.queueDelayMs),
      toFittingInt(row.syncRttMs)
    ]
  };
}

/**
 * The values to store for a row mapSensorLogRow() accepted: with its sensor's
 * offsets applied, or `values` unchanged when it has none.
 *
 * The row is checked BEFORE the offset, so what errorlog reports is what the
 * sensor sent. A corrected row can only fail the same check at the very edge of
 * a column (990 degrees + 20), which is a corrupt reading already; that one is
 * stored uncorrected rather than lost.
 */
function correctedValues(row, values, offsets) {
  const fixed = applyOffsets(row, offsets.get(Number(row.sensorID)));
  return fixed === row ? values : mapSensorLogRow(fixed).values ?? values;
}

// ===========================================================================
// Corrupt readings
//
// A refused row is DISCARDED - it can never be stored, so keeping it would
// wedge the queue it sits in. Discarding it silently would mean a sensor could
// degrade for a week with nothing to show for it, so it is recorded in
// errorlog first and only then dropped from sensorRecord.
// ===========================================================================

const DATA_CORRUPT = 'data corrupt';

// Errors meaning "this DATA cannot be stored", as opposed to a server or
// connection fault. Matching errnos is a backstop, not the mechanism:
// mapSensorLogRow() is meant to catch these before MySQL ever sees them, and
// the 1452/1216 note in server.js is the standing warning that which errno you
// get is not something the application controls.
const DATA_FAULT_ERRNOS = new Set([
  1264,  // ER_WARN_DATA_OUT_OF_RANGE
  1265,  // WARN_DATA_TRUNCATED
  1292,  // ER_TRUNCATED_WRONG_VALUE - a datetime that will not parse
  1366,  // ER_TRUNCATED_WRONG_VALUE_FOR_FIELD
  1406   // ER_DATA_TOO_LONG
]);

const isDataFault = (err) => DATA_FAULT_ERRNOS.has(err.errno);

/**
 * Record one refused reading, stamped with the time the READING was taken.
 *
 * occurredAt, not createdAt: createdAt is when the server happened to receive
 * it, so a backlog replayed after six hours offline would file every corrupt
 * row under the moment the network came back. The point of the record is to
 * find when the sensor actually misbehaved.
 *
 * Never throws. It runs while answering a request whose whole purpose is to
 * stop one bad row taking the others down; letting the bookkeeping fail the
 * response would rebuild the exact trap it exists to remove.
 */
async function logCorruptRow({ sensorID, fault, time, timeConfidence }) {
  // If the TIME is what is corrupt it cannot go into a TIMESTAMP either, so the
  // column is left NULL and the raw value is kept in the message instead.
  const badTime = datetimeFault(time);
  const occurredAt = badTime ? null : toSqlDateTime(toEpochMs(time));

  const confidence = TIME_CONFIDENCE.includes(timeConfidence)
    ? timeConfidence
    : 'UNKNOWN';

  const message = badTime ? `${fault} (raw time ${JSON.stringify(time)})` : fault;

  try {
    // A row from a sensor fitted nowhere (swapped out, or an ID from a rebuilt
    // database) is still worth recording; only the link to a place is not.
    const groupID = await currentGroupOf(SENSOR, toInt(sensorID));
    const text = groupID == null
      ? `${message} (from unknown sensorID ${sensorID})`
      : message;

    await pool.execute(
      `INSERT INTO errorlog
         (groupID, errorType, errorMessage, severity, occurredAt, timeConfidence)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [groupID, DATA_CORRUPT, text, 'MEDIUM', occurredAt, confidence]);
  } catch (err) {
    console.error('errorlog write failed:', err.code || err.message);
  }
}

// ===========================================================================
// Single-row upload. One handler, mounted at both paths.
//
// The two routes were byte-identical apart from C5A additionally requiring
// windSpeed/windDirection to be present - so the difference is a required-field
// list, not a handler. The Pi's STREAM_ROUTES map keeps pointing at whichever
// path its stream uses; nothing on the device changes.
//
// This is NOT what /api/sensorLogBatch replaces: the batch route is a
// requirement, not an optimisation of this one (timeSyncPlan.md §7a). Both stay.
// ===========================================================================
function singleRowUpload(label, requiredFields) {
  return asyncRoute(async (req, res) => {
    for (const field of requiredFields) {
      if (req.body[field] == null) {
        return res.status(400).json({ message: `Missing ${label} data` });
      }
    }

    const mapped = mapSensorLogRow(req.body);

    if (mapped.fault) {
      await logCorruptRow({
        sensorID: req.body.sensorID,
        fault: mapped.fault,
        time: req.body.time,
        timeConfidence: req.body.timeConfidence
      });

      // 200, not 400, and the status is load-bearing for the same reason the
      // 409 in server.js is: _send_one_by_one() in client.py stops its loop on
      // ANY non-200 and leaves the row unretired, so a 400 on a row that can
      // never succeed is retried unchanged forever and wedges that queue. The
      // reading is refused either way - `rejected` is how the Pi is told, and
      // errorlog above is where the evidence lives.
      return res.status(200).json({
        success: true,
        rejected: true,
        stored: 0,
        message: `${label} row rejected as corrupt: ${mapped.fault}`
      });
    }

    const groupID = await currentGroupOf(SENSOR, toInt(req.body.sensorID));
    if (groupID == null) return unknownSensor(res, req.body.sensorID);

    const offsets = await offsetsOf([req.body.sensorID]);

    const [result] = await pool.execute(
      SENSORLOG_INSERT_PREFIX + SENSORLOG_PLACEHOLDERS + SENSORLOG_INSERT_SUFFIX,
      withGroup(correctedValues(req.body, mapped.values, offsets), groupID)
    );

    res.status(200).json({
      success: true,
      logID: result.insertId,
      duplicate: result.affectedRows === 0
    });
  });
}

router.post('/getDataDHT', singleRowUpload('DHT', []));

// windSpeed/windDirection are what make a row a C5A row, so unlike the shared
// validator they are required here.
router.post('/getDataC5A', singleRowUpload('C5A', ['windSpeed', 'windDirection']));

/**
 * Batch insert - required, not an optimisation (timeSyncPlan.md §7a).
 *
 * One POST per row means one MySQL transaction per row, and with
 * innodb_flush_log_at_trx_commit = 1 that is one fsync per row (~8-15 ms on
 * the spinning-disk server). A 6-hour backlog across 4 Pis is ~17k rows:
 * ~4 minutes of pure fsync one-at-a-time, ~1.3 s batched at 200/POST. While
 * that drain grinds, live inserts from the other Pis queue behind it.
 */
router.post('/sensorLogBatch', asyncRoute(async (req, res) => {
  const rows = Array.isArray(req.body) ? req.body : req.body.rows;

  if (!Array.isArray(rows) || rows.length === 0) {
    return res.status(400).json({ success: false, message: 'rows array required' });
  }

  if (rows.length > MAX_BATCH_ROWS) {
    return res.status(413).json({
      success: false,
      message: `batch too large, max ${MAX_BATCH_ROWS} rows`
    });
  }

  const accepted = [];   // { index, values, row } for rows that can be stored
  const rejected = [];   // indices into `rows`, which is what the Pi reads
  const corrupt = [];    // rows to record in errorlog before they are dropped

  rows.forEach((row, i) => {
    const mapped = mapSensorLogRow(row);

    if (mapped.fault) {
      rejected.push(i);
      corrupt.push({
        sensorID: row.sensorID,
        fault: mapped.fault,
        time: row.time,
        timeConfidence: row.timeConfidence
      });
      return;
    }

    accepted.push({ index: i, values: mapped.values, row });
  });

  // sensorID -> place, one query for the batch. Any row whose sensor is not
  // fitted anywhere answers the whole batch with 409, the same as the foreign
  // key used to: the Pi stamps its CURRENT sensorID on every row it sends, so
  // after it re-registers the same rows come back under an ID that resolves.
  // `deviceUUID` is absent from a Pi with older code.
  const groups = await currentGroupsOf(
    SENSOR, accepted.map(a => a.row.sensorID), req.body.deviceUUID ?? null);

  const offsets = await offsetsOf(accepted.map(a => a.row.sensorID));

  for (const entry of accepted) {
    const groupID = groups.get(Number(entry.row.sensorID));
    if (groupID == null) return unknownSensor(res, entry.row.sensorID);
    entry.values = withGroup(correctedValues(entry.row, entry.values, offsets), groupID);
  }

  let stored = 0;
  let firstLogID = null;

  if (accepted.length > 0) {
    const sql = SENSORLOG_INSERT_PREFIX +
      accepted.map(() => SENSORLOG_PLACEHOLDERS).join(', ') +
      SENSORLOG_INSERT_SUFFIX;

    try {
      const [result] = await pool.query(sql, accepted.flatMap(a => a.values));
      stored = result.affectedRows;
      firstLogID = result.insertId;
    } catch (err) {
      // mapSensorLogRow() is supposed to have caught every one of these, so
      // reaching here means a value it does not know about. Rather than let one
      // row lose the other 499 - and wedge the queue behind them - insert them
      // one at a time to find out which. Slow, and it only runs when something
      // has already gone wrong.
      if (!isDataFault(err)) throw err;

      console.warn(`sensorLogBatch: ${err.code} in a batch of ${accepted.length}` +
                   ` - isolating rows`);

      for (const entry of accepted) {
        try {
          const [one] = await pool.execute(
            SENSORLOG_INSERT_PREFIX + SENSORLOG_PLACEHOLDERS + SENSORLOG_INSERT_SUFFIX,
            entry.values
          );
          stored += one.affectedRows;
          if (firstLogID === null && one.insertId) firstLogID = one.insertId;
        } catch (rowErr) {
          if (!isDataFault(rowErr)) throw rowErr;

          rejected.push(entry.index);
          corrupt.push({
            sensorID: entry.row.sensorID,
            fault: `refused by the database: ${rowErr.code} - ${rowErr.sqlMessage}`,
            time: entry.row.time,
            timeConfidence: entry.row.timeConfidence
          });
        }
      }
    }
  }

  // Sequential, not Promise.all: a batch is normally all-good and this loop
  // does nothing, while the case it does run for is a sensor emitting garbage -
  // exactly when firing 500 concurrent inserts at the pool is least welcome.
  for (const entry of corrupt) {
    await logCorruptRow(entry);
  }

  if (corrupt.length > 0) {
    console.warn(`sensorLogBatch: ${corrupt.length} of ${rows.length} rows ` +
                 `recorded as "${DATA_CORRUPT}" and dropped`);
  }

  // 200 even when EVERY row was corrupt. This used to answer 400 'no valid
  // rows', which the Pi treats like any other non-200 - it left them unretired
  // and re-sent the same all-bad batch every cycle, forever. A row that can
  // never be stored has to be reported as handled, or it blocks the ones behind
  // it; `rejected` is what says it was not kept.
  //
  // `inserted` counts rows the Pi may clear from its cache. `stored` excludes
  // duplicates the unique key absorbed - a replayed backlog can legitimately be
  // all duplicates.
  res.status(200).json({
    success: true,
    inserted: rows.length - rejected.length,
    stored,
    firstLogID,
    rejected
  });

}));

module.exports = router
