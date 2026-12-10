-- ============================================================================
-- Clear ALL data - every table emptied, schema untouched   (V4)
--
--     mysql -u seniordashboard -p sensor_dashboard_v4 < database/clear_all_data.sql
--
-- This is the full reset. Tables, columns, indexes and foreign keys all
-- survive; every row goes. To rebuild the SCHEMA as well, run
-- database/Database_v4.sql instead - it drops and recreates
-- sensor_dashboard_v4 from scratch. For a v3.6 database, use this file from
-- git history before V4: the table names differ.
--
-- schemaversion IS DELIBERATELY NOT EMPTIED. It records which migrations have
-- run; clearing it would make every migration look unapplied. It holds
-- bookkeeping, not application data. Do not add it to the DELETE list below.
--
-- BACK UP FIRST if anything might matter:
--     mysqldump -u root -p sensor_dashboard_v4 > full_backup.sql
--
-- STOP THE PIs FIRST, for two reasons:
--   1. Every client caches its sensorID / actuatorID. A sensor Pi recovers by
--      itself (a 409 makes it re-register) and so does an actuator Pi (a 404),
--      but each one costs a failed upload or a missed poll first.
--   2. They re-register within one maintenance cycle, so a running Pi will
--      start refilling device, location, sensor and the groups before you have
--      finished reading the output.
--
--     sudo systemctl stop "sensor@*" mist fan
--
-- DELETE rather than TRUNCATE: TRUNCATE needs the DROP privilege, which the
-- app user does not have, and it is refused on any table another table
-- points at - which here is most of them.
--
-- FOREIGN_KEY_CHECKS is disabled for the duration so the order below does not
-- have to be a correct topological sort. It is session-scoped, so nothing
-- outside this script is affected even if it aborts halfway.
-- ============================================================================


SET FOREIGN_KEY_CHECKS = 0;

-- Actuators: the log, the places, the hardware
DELETE FROM actuatorlog;
DELETE FROM ActuatorGroupHistory;
DELETE FROM ActuatorGroup;
DELETE FROM actuator;

-- Sensors: the readings, the places, the hardware
DELETE FROM sensorRecord;
DELETE FROM errorlog;
DELETE FROM GroupHistory;
DELETE FROM SensorGroup;
DELETE FROM sensor;

-- Devices and their on/off history
DELETE FROM deviceevent;
DELETE FROM devicesession;
DELETE FROM devicestatus;
DELETE FROM deviceOSHistory;
DELETE FROM device;

-- Shared lookups and config
-- (schemaversion is NOT here on purpose - see the header.)
DELETE FROM location;
DELETE FROM samplingconfig;

SET FOREIGN_KEY_CHECKS = 1;


-- Auto-increment counters keep climbing after a DELETE, so the next place
-- registers as #11 rather than #1. Purely cosmetic - nothing cares where the
-- numbering starts - but groupID is what the dashboard's pickers and legends
-- show. ALTER is a privilege the app user does not have; run this as root if
-- you want it:
--
--   ALTER TABLE SensorGroup   AUTO_INCREMENT = 1;
--   ALTER TABLE ActuatorGroup AUTO_INCREMENT = 1;
--   ALTER TABLE sensor        AUTO_INCREMENT = 1;
--   ALTER TABLE actuator      AUTO_INCREMENT = 1;
--   ALTER TABLE device        AUTO_INCREMENT = 1;
--   ALTER TABLE location      AUTO_INCREMENT = 1;
--   ALTER TABLE sensorRecord  AUTO_INCREMENT = 1;
--   ALTER TABLE actuatorlog   AUTO_INCREMENT = 1;
--
-- If you do reset actuatorlog, restart the mist and fan clients with their
-- state files removed (mist_state.json / fan_state.json): each remembers the
-- last actionID it ran and ignores any command numbered at or below it.


SELECT '--- after ---' AS '';

SELECT 'actuator' AS table_, COUNT(*) AS rows_ FROM actuator
UNION ALL SELECT 'ActuatorGroup',        COUNT(*) FROM ActuatorGroup
UNION ALL SELECT 'ActuatorGroupHistory', COUNT(*) FROM ActuatorGroupHistory
UNION ALL SELECT 'actuatorlog',          COUNT(*) FROM actuatorlog
UNION ALL SELECT 'sensor',               COUNT(*) FROM sensor
UNION ALL SELECT 'SensorGroup',          COUNT(*) FROM SensorGroup
UNION ALL SELECT 'GroupHistory',         COUNT(*) FROM GroupHistory
UNION ALL SELECT 'sensorRecord',         COUNT(*) FROM sensorRecord
UNION ALL SELECT 'errorlog',             COUNT(*) FROM errorlog
UNION ALL SELECT 'device',               COUNT(*) FROM device
UNION ALL SELECT 'deviceOSHistory',      COUNT(*) FROM deviceOSHistory
UNION ALL SELECT 'deviceevent',          COUNT(*) FROM deviceevent
UNION ALL SELECT 'devicesession',        COUNT(*) FROM devicesession
UNION ALL SELECT 'devicestatus',         COUNT(*) FROM devicestatus
UNION ALL SELECT 'location',             COUNT(*) FROM location
UNION ALL SELECT 'samplingconfig',       COUNT(*) FROM samplingconfig;


-- ----------------------------------------------------------------------------
-- What comes back on its own, and what does not
--
-- Registration is find-or-create on every client, so most of this refills the
-- moment a Pi reconnects: device, location, sensor, actuator and one group per
-- place. IDs will be different from before.
--
-- What does NOT come back:
--   samplingconfig  - BOTH intervals go. GET /api/schedule then falls back to
--                     the code defaults, 5 s sampling and a 60 s upload, and a
--                     Pi keeps whatever it last polled until it polls again -
--                     so the dashboard and the fleet disagree until then, with
--                     nothing on screen saying so. Set both again from the
--                     dashboard if you had them on something else.
--   group history   - which hardware used to be at each place. A fresh
--                     registration starts every place with no history.
-- ----------------------------------------------------------------------------
