-- =====================================================================
-- Copy everything in sensor_dashboard_v3_6 into a NEW, EMPTY sensor_dashboard_v4
--
--     mysql -u root -p < database/Database_v4.sql            (build V4 first)
--     mysql -u root -p < database/migrate_v3.6_to_v4.sql
--
-- v3.6 is only READ. Nothing in it is changed or deleted, so it stays as the
-- archive and the way back. The target must be empty: the script stops before
-- writing anything if V4 already has devices in it. If it fails part way,
-- rebuild V4 with Database_v4.sql and run it again.
--
-- The two database names are written out in full below. If yours differ,
-- replace `sensor_dashboard_v3_6` and `sensor_dashboard_v4` throughout.
--
-- HOW v3.6 BECOMES V4  (design: docs/plans/v4Plan.md)
--
--   Every v3.6 Sensor becomes a V4 `sensor` with the SAME sensorID, and every
--   Actuator an `actuator` with the same actuatorID. A place is (location,
--   type), so the v3.6 rows sharing a location and a type become ONE group:
--
--     * the hardware fitted there is the one heard from most recently (its
--       newest reading or log row);
--     * the others become history rows, oldest first, dated by when the
--       newer one was first heard from;
--     * the group takes the fitted hardware's ID as its groupID, so a place
--       with one sensor keeps the number - and the chart colour - it had in
--       v3.6. Groups created later are numbered above them.
--
--   KEPT AS THEY WERE, so the Pis can switch to V4 without re-registering:
--   deviceID, sensorID, actuatorID, locationID, and actuatorlog.actionID. The
--   last one matters most: the mist and fan clients remember the actionID
--   they last applied, and a renumbered log would make the newest command
--   look new and run it again.
--
--   SensorLog rows keep their ID as recordID. If two sensors at one place
--   took a reading at the same tick, the fitted sensor's reading is kept (the
--   place takes one reading per tick); the report counts any that were not.
--
--   actuatorlog.recordedAt has microseconds in V4 and a unique key on
--   (groupID, triggerSource, recordedAt). v3.6 kept whole seconds, so rows
--   that share a second are spread a microsecond apart instead of dropped.
--
--   NOT CARRIED OVER, because V4 has nowhere to put them and nothing read
--   them: Location latitude/longitude, SensorOffset.vpdOffset, ClimateRules
--   and ClimateRuleActuator. The report counts them first.
-- =====================================================================

USE `sensor_dashboard_v4`;

-- ---------------------------------------------------------------------
-- 0. Refuse to run into a database that already holds data
-- ---------------------------------------------------------------------
DROP PROCEDURE IF EXISTS `_mig_require_empty`;
DELIMITER //
CREATE PROCEDURE `_mig_require_empty`()
BEGIN
  IF (SELECT COUNT(*) FROM `device`) > 0 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'sensor_dashboard_v4 already has devices - rebuild it with Database_v4.sql first';
  END IF;
END//
DELIMITER ;
CALL `_mig_require_empty`();
DROP PROCEDURE `_mig_require_empty`;

-- What will not come across, shown before anything is written.
SELECT
  (SELECT COUNT(*) FROM `sensor_dashboard_v3_6`.`Location`
    WHERE latitude IS NOT NULL OR longitude IS NOT NULL)         AS locations_with_coordinates_dropped,
  (SELECT COUNT(*) FROM `sensor_dashboard_v3_6`.`SensorOffset`
    WHERE vpdOffset IS NOT NULL AND vpdOffset <> 0)              AS vpd_offsets_dropped,
  (SELECT COUNT(*) FROM `sensor_dashboard_v3_6`.`ClimateRules`)  AS climate_rules_dropped;

-- ---------------------------------------------------------------------
-- 1. Shared and device tables: same rows, same IDs
-- ---------------------------------------------------------------------
INSERT INTO `location` (`locationID`, `locationName`, `description`, `createdAt`)
SELECT locationID, locationName, description, createdAt
FROM `sensor_dashboard_v3_6`.`Location`;

INSERT INTO `device` (`deviceID`, `deviceUUID`, `devicename`, `description`, `createdAt`)
SELECT deviceID, deviceUUID, hostname, description, createdAt
FROM `sensor_dashboard_v3_6`.`Device`;

INSERT INTO `devicestatus`
  (`deviceID`, `connectionStatus`, `lastHeartbeat`, `bootID`, `bootAt`,
   `lastSyncAt`, `lastSyncOffsetMs`, `lastSyncRttMs`, `updatedAt`)
SELECT deviceID, connectionStatus, lastHeartbeat, bootID, bootAt,
       lastSyncAt, lastSyncOffsetMs, lastSyncRttMs, updatedAt
FROM `sensor_dashboard_v3_6`.`DeviceStatus`;

INSERT INTO `deviceevent`
  (`eventID`, `deviceID`, `eventType`, `occurredAt`, `detectedAt`, `bootID`, `source`, `detail`)
SELECT eventID, deviceID, eventType, occurredAt, detectedAt, bootID, source, detail
FROM `sensor_dashboard_v3_6`.`DeviceEvent`;

-- durationSeconds is a generated column in both; it recomputes itself.
INSERT INTO `devicesession`
  (`sessionID`, `deviceID`, `bootID`, `startedAt`, `endedAt`, `endReason`, `endAccuracy`)
SELECT sessionID, deviceID, bootID, startedAt, endedAt, endReason, endAccuracy
FROM `sensor_dashboard_v3_6`.`DeviceSession`;

-- The whole history replaces the one default row Database_v4.sql seeded; the
-- backend reads the newest row, so the active schedule carries on unchanged.
DELETE FROM `samplingconfig`;
INSERT INTO `samplingconfig`
  (`configID`, `periodSeconds`, `sendSeconds`, `effectiveFrom`, `active`, `note`, `createdAt`)
SELECT configID, periodSeconds, sendSeconds, effectiveFrom, active, note, createdAt
FROM `sensor_dashboard_v3_6`.`SamplingConfig`;

-- ---------------------------------------------------------------------
-- 2. Sensors, their places, and their readings
-- ---------------------------------------------------------------------

-- Working table: every v3.6 sensor, when it was first and last heard from,
-- and the place it belongs to. A real table, not TEMPORARY, because MySQL
-- cannot open a temporary table twice in one statement. Dropped at the end.
DROP TABLE IF EXISTS `_mig_sensor`;
CREATE TABLE `_mig_sensor` AS
SELECT s.sensorID, s.deviceID, t.sensorType AS type, s.locationID,
       s.sensorDescription, s.createdAt,
       COALESCE((SELECT MIN(l.datetime) FROM `sensor_dashboard_v3_6`.`SensorLog` l
                 WHERE l.sensorID = s.sensorID), s.createdAt) AS firstSeen,
       COALESCE((SELECT MAX(l.datetime) FROM `sensor_dashboard_v3_6`.`SensorLog` l
                 WHERE l.sensorID = s.sensorID), s.createdAt) AS lastSeen
FROM `sensor_dashboard_v3_6`.`Sensor` s
JOIN `sensor_dashboard_v3_6`.`SensorType` t ON t.typeID = s.typeID;

-- Within each place, oldest first. The last one is fitted, and lends the
-- group its ID.
DROP TABLE IF EXISTS `_mig_sensor_place`;
CREATE TABLE `_mig_sensor_place` AS
SELECT sensorID, deviceID, locationID, firstSeen,
       ROW_NUMBER() OVER w AS rn,
       LAG(sensorID) OVER w AS previousID,
       LAST_VALUE(sensorID) OVER (PARTITION BY locationID, type ORDER BY lastSeen, sensorID
                                  ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS groupID
FROM `_mig_sensor`
WINDOW w AS (PARTITION BY locationID, type ORDER BY lastSeen, sensorID);

-- Offsets: the newest SensorOffset row per sensor, if there is one.
INSERT INTO `sensor`
  (`sensorID`, `deviceID`, `type`, `sensorDescription`,
   `tempOffset`, `humidityOffset`, `windspeedOffset`, `windDirOffset`,
   `appliedAt`, `appliedBy`, `notes`, `createdAt`)
SELECT m.sensorID, m.deviceID, m.type, m.sensorDescription,
       COALESCE(o.tempOffset, 0), COALESCE(o.humidityOffset, 0),
       COALESCE(o.windspeedOffset, 0), COALESCE(o.windDirOffset, 0),
       o.appliedAt, o.appliedBy, o.notes, m.createdAt
FROM `_mig_sensor` m
LEFT JOIN `sensor_dashboard_v3_6`.`SensorOffset` o ON o.offsetID = (
  SELECT MAX(offsetID) FROM `sensor_dashboard_v3_6`.`SensorOffset` WHERE sensorID = m.sensorID
);

INSERT INTO `SensorGroup` (`groupID`, `sensorID`, `deviceID`, `locationID`)
SELECT groupID, sensorID, deviceID, locationID
FROM `_mig_sensor_place`
WHERE sensorID = groupID;

INSERT INTO `GroupHistory` (`groupID`, `oldSensorID`, `newSensorID`, `updatedAt`)
SELECT groupID, previousID, sensorID, firstSeen
FROM `_mig_sensor_place`
WHERE previousID IS NOT NULL
ORDER BY groupID, rn;

-- The fitted sensor's rows go in first, so on a shared tick its reading is
-- the one the unique key keeps.
INSERT INTO `sensorRecord`
  (`recordID`, `groupID`, `temperature`, `humidity`, `windspeed`, `windDirection`, `VPD`,
   `timeConfidence`, `tickJitterMs`, `readLatencyMs`, `queueDelayMs`, `syncRttMs`,
   `recordedAt`, `datetime`)
SELECT l.logID, p.groupID, l.temperature, l.humidity, l.windspeed, l.windDirection, l.VPD,
       l.timeConfidence, l.tickJitterMs, l.readLatencyMs, l.queueDelayMs, l.syncRttMs,
       l.recordedAt, l.datetime
FROM `sensor_dashboard_v3_6`.`SensorLog` l
JOIN `_mig_sensor_place` p ON p.sensorID = l.sensorID
ORDER BY p.rn DESC, l.logID
ON DUPLICATE KEY UPDATE `sensorRecord`.`groupID` = `sensorRecord`.`groupID`;

INSERT INTO `errorlog`
  (`errorID`, `groupID`, `errorType`, `errorMessage`, `severity`, `occurredAt`,
   `timeConfidence`, `createdAt`)
SELECT e.errorID, p.groupID, e.errorType, e.errorMessage, e.severity, e.occurredAt,
       e.timeConfidence, e.createdAt
FROM `sensor_dashboard_v3_6`.`ErrorLog` e
LEFT JOIN `_mig_sensor_place` p ON p.sensorID = e.sensorID;

-- ---------------------------------------------------------------------
-- 3. Actuators, their places, and their log
-- ---------------------------------------------------------------------
DROP TABLE IF EXISTS `_mig_actuator`;
CREATE TABLE `_mig_actuator` AS
SELECT a.actuatorID, a.deviceID, t.typeName AS type, a.locationID,
       a.actuatorName, a.description, a.status, a.statusUpdatedAt, a.isActive, a.createdAt,
       COALESCE((SELECT MIN(l.recordedAt) FROM `sensor_dashboard_v3_6`.`ActuatorLog` l
                 WHERE l.actuatorID = a.actuatorID), a.createdAt) AS firstSeen,
       COALESCE((SELECT MAX(l.recordedAt) FROM `sensor_dashboard_v3_6`.`ActuatorLog` l
                 WHERE l.actuatorID = a.actuatorID), a.createdAt) AS lastSeen
FROM `sensor_dashboard_v3_6`.`Actuator` a
JOIN `sensor_dashboard_v3_6`.`ActuatorType` t ON t.typeID = a.typeID;

DROP TABLE IF EXISTS `_mig_actuator_place`;
CREATE TABLE `_mig_actuator_place` AS
SELECT actuatorID, deviceID, locationID, firstSeen,
       ROW_NUMBER() OVER w AS rn,
       LAG(actuatorID) OVER w AS previousID,
       LAST_VALUE(actuatorID) OVER (PARTITION BY locationID, type ORDER BY lastSeen, actuatorID
                                    ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS groupID
FROM `_mig_actuator`
WINDOW w AS (PARTITION BY locationID, type ORDER BY lastSeen, actuatorID);

INSERT INTO `actuator`
  (`actuatorID`, `deviceID`, `type`, `actuatorName`, `actuatordescription`,
   `status`, `statusUpdatedAt`, `isActive`, `createdAt`)
SELECT actuatorID, deviceID, type, actuatorName, description,
       status, statusUpdatedAt, isActive, createdAt
FROM `_mig_actuator`;

INSERT INTO `ActuatorGroup` (`groupID`, `actuatorID`, `deviceID`, `locationID`)
SELECT groupID, actuatorID, deviceID, locationID
FROM `_mig_actuator_place`
WHERE actuatorID = groupID;

INSERT INTO `ActuatorGroupHistory` (`groupID`, `oldActuatorID`, `newActuatorID`, `updatedAt`)
SELECT groupID, previousID, actuatorID, firstSeen
FROM `_mig_actuator_place`
WHERE previousID IS NOT NULL
ORDER BY groupID, rn;

-- actionID kept. Rows sharing (place, source, second) are spread one
-- microsecond apart, in actionID order, so the new unique key holds them all.
INSERT INTO `actuatorlog`
  (`actionID`, `groupID`, `action`, `pwmDutyPercent`, `durationSeconds`, `pulseCount`, `rpm`,
   `triggerSource`, `recordedAt`)
SELECT x.actionID, x.groupID, x.action, x.pwmDutyPercent, x.durationSeconds, x.pulseCount, x.rpm,
       x.triggerSource, x.recordedAt + INTERVAL x.spread MICROSECOND
FROM (
  SELECT l.*, p.groupID,
         ROW_NUMBER() OVER (PARTITION BY p.groupID, l.triggerSource, l.recordedAt
                            ORDER BY l.actionID) - 1 AS spread
  FROM `sensor_dashboard_v3_6`.`ActuatorLog` l
  JOIN `_mig_actuator_place` p ON p.actuatorID = l.actuatorID
) x
ORDER BY x.actionID;

-- ---------------------------------------------------------------------
-- 4. Report
-- ---------------------------------------------------------------------

-- Row counts, v3.6 against V4. Every pair should match except
-- sensorRecord, which is lower only by readings_merged below.
SELECT 'device'       AS `table`, (SELECT COUNT(*) FROM `sensor_dashboard_v3_6`.`Device`)        AS v3_6, (SELECT COUNT(*) FROM `device`)       AS v4
UNION ALL SELECT 'devicestatus',   (SELECT COUNT(*) FROM `sensor_dashboard_v3_6`.`DeviceStatus`),  (SELECT COUNT(*) FROM `devicestatus`)
UNION ALL SELECT 'deviceevent',    (SELECT COUNT(*) FROM `sensor_dashboard_v3_6`.`DeviceEvent`),   (SELECT COUNT(*) FROM `deviceevent`)
UNION ALL SELECT 'devicesession',  (SELECT COUNT(*) FROM `sensor_dashboard_v3_6`.`DeviceSession`), (SELECT COUNT(*) FROM `devicesession`)
UNION ALL SELECT 'samplingconfig', (SELECT COUNT(*) FROM `sensor_dashboard_v3_6`.`SamplingConfig`),(SELECT COUNT(*) FROM `samplingconfig`)
UNION ALL SELECT 'location',       (SELECT COUNT(*) FROM `sensor_dashboard_v3_6`.`Location`),      (SELECT COUNT(*) FROM `location`)
UNION ALL SELECT 'sensor',         (SELECT COUNT(*) FROM `sensor_dashboard_v3_6`.`Sensor`),        (SELECT COUNT(*) FROM `sensor`)
UNION ALL SELECT 'sensorRecord',   (SELECT COUNT(*) FROM `sensor_dashboard_v3_6`.`SensorLog`),     (SELECT COUNT(*) FROM `sensorRecord`)
UNION ALL SELECT 'errorlog',       (SELECT COUNT(*) FROM `sensor_dashboard_v3_6`.`ErrorLog`),      (SELECT COUNT(*) FROM `errorlog`)
UNION ALL SELECT 'actuator',       (SELECT COUNT(*) FROM `sensor_dashboard_v3_6`.`Actuator`),      (SELECT COUNT(*) FROM `actuator`)
UNION ALL SELECT 'actuatorlog',    (SELECT COUNT(*) FROM `sensor_dashboard_v3_6`.`ActuatorLog`),   (SELECT COUNT(*) FROM `actuatorlog`);

SELECT (SELECT COUNT(*) FROM `sensor_dashboard_v3_6`.`SensorLog`) - (SELECT COUNT(*) FROM `sensorRecord`)
       AS readings_merged;

-- The places. `was` lists every v3.6 ID that ended up at the place.
SELECT 'sensor' AS kind, g.groupID, loc.locationName, s.type,
       g.sensorID AS fitted,
       (SELECT GROUP_CONCAT(p.sensorID ORDER BY p.rn) FROM `_mig_sensor_place` p
         WHERE p.groupID = g.groupID) AS was
FROM `SensorGroup` g
JOIN `sensor` s ON s.sensorID = g.sensorID
LEFT JOIN `location` loc ON loc.locationID = g.locationID
UNION ALL
SELECT 'actuator', g.groupID, loc.locationName, a.type,
       g.actuatorID,
       (SELECT GROUP_CONCAT(p.actuatorID ORDER BY p.rn) FROM `_mig_actuator_place` p
         WHERE p.groupID = g.groupID)
FROM `ActuatorGroup` g
JOIN `actuator` a ON a.actuatorID = g.actuatorID
LEFT JOIN `location` loc ON loc.locationID = g.locationID
ORDER BY kind DESC, groupID;

DROP TABLE `_mig_sensor_place`;
DROP TABLE `_mig_sensor`;
DROP TABLE `_mig_actuator_place`;
DROP TABLE `_mig_actuator`;

INSERT INTO `schemaversion` (`migrationID`, `description`)
VALUES ('M008-data', 'v3.6 data copied in by migrate_v3.6_to_v4.sql');

-- Next: grant the app user on sensor_dashboard_v4 (see Database_v4.sql), set
-- DB_NAME=sensor_dashboard_v4 in dashboard/backend/.env, restart the backend.
