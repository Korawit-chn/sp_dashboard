-- =====================================================================
-- M010 - every sensor has its own UID
--
--     cmd /c "mysql -u root -p < database\M010_sensor_uid.sql"
--
-- Only for a sensor_dashboard_v4 that was created before 2026-12-12. A
-- database built from today's Database_v4.sql already has these columns.
--
-- Needs ALTER, so run it as ROOT. The backend's user has data rights only.
-- It adds two columns and changes no existing value. Run it BEFORE starting
-- the backend version that uses them; an older backend ignores them.
--
--   sensor.sensorUUID      The UID in the sensor's own config file on its Pi.
--                          NULL for a sensor whose Pi has not sent one yet.
--                          UNIQUE, so two sensors can never share one.
--   SensorGroup.isCurrent  1 for the place a sensor is at now, 0 for a place
--                          it has been moved away from.
--
-- Design: docs/plans/multiSensorPlan.md, Part A.
-- =====================================================================

USE `sensor_dashboard_v4`;

-- MySQL 8 has no ADD COLUMN IF NOT EXISTS. Running this file again stops here
-- with "Duplicate column name" and changes nothing.
ALTER TABLE `sensor`
  ADD COLUMN `sensorUUID` CHAR(36) DEFAULT NULL AFTER `sensorID`,
  ADD UNIQUE KEY `uq_sensor_uuid` (`sensorUUID`);

-- Every place that exists now is its sensor's current one: until now a sensor
-- was only ever fitted at a single place.
ALTER TABLE `SensorGroup`
  ADD COLUMN `isCurrent` TINYINT(1) NOT NULL DEFAULT 1 AFTER `locationID`;

INSERT INTO `schemaversion` (`migrationID`, `description`) VALUES
  ('M010', 'Sensor UID: sensor.sensorUUID and SensorGroup.isCurrent');

-- Check: new_columns should be 2.
SELECT
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'sensor_dashboard_v4'
      AND ((table_name = 'sensor' AND column_name = 'sensorUUID')
        OR (table_name = 'SensorGroup' AND column_name = 'isCurrent'))) AS new_columns,
  (SELECT COUNT(*) FROM `sensor`)                                       AS sensors,
  (SELECT COUNT(*) FROM `SensorGroup` WHERE isCurrent = 1)              AS current_places;
