-- ============================================================================
-- Clear collected sensor data   (V4)
--
--     mysql -u seniordashboard -p sensor_dashboard_v4 < database/clear_sensor_data.sql
--
-- AS WRITTEN, this deletes readings only (level 1). Places, sensors and their
-- IDs all stay, and the Pis keep working. Levels 2 and 3 are commented out -
-- running this file blind does the least damage on purpose, and the wider
-- resets have to be uncommented deliberately.
--
-- BACK UP FIRST if the rows might matter:
--     mysqldump -u root -p sensor_dashboard_v4 sensorRecord > sensorrecord_backup.sql
--
-- STOP THE PIs BEFORE LEVEL 2 OR 3. A sensor Pi whose sensorID has gone gets
-- a 409 and re-registers by itself, but the batch it was sending waits for the
-- next upload, and a running Pi refills the tables while you are still looking
-- at them. Level 1 is safe with the Pis running.
--
--     sudo systemctl stop "sensor@*"
--     ...run this...
--     sudo systemctl start "sensor@*"
--
-- Actuators are untouched by levels 1 and 2. Level 3 deletes devices, and an
-- actuator Pi is a device too - see there.
-- ============================================================================


SELECT '--- before ---' AS '';

SELECT 'sensorRecord' AS table_, COUNT(*) AS rows_ FROM sensorRecord
UNION ALL SELECT 'SensorGroup',   COUNT(*) FROM SensorGroup
UNION ALL SELECT 'GroupHistory',  COUNT(*) FROM GroupHistory
UNION ALL SELECT 'sensor',        COUNT(*) FROM sensor
UNION ALL SELECT 'device',        COUNT(*) FROM device
UNION ALL SELECT 'deviceevent',   COUNT(*) FROM deviceevent
UNION ALL SELECT 'devicesession', COUNT(*) FROM devicesession
UNION ALL SELECT 'devicestatus',  COUNT(*) FROM devicestatus
UNION ALL SELECT 'errorlog',      COUNT(*) FROM errorlog;


-- ----------------------------------------------------------------------------
-- LEVEL 1 - readings only  (active)
--
-- Places, sensors, devices and their history all survive. Charts go empty and
-- nothing has to be restarted.
--
-- DELETE rather than TRUNCATE because TRUNCATE needs the DROP privilege, which
-- the app user does not have. recordID keeps counting from where it was; see
-- the note at the bottom if you want it reset.
-- ----------------------------------------------------------------------------

DELETE FROM sensorRecord;


-- ----------------------------------------------------------------------------
-- LEVEL 2 - places and sensor registrations as well
--
-- Deleting a sensor cascades to the place it is fitted at (SensorGroup), and
-- from there to that place's readings and history. errorlog.groupID is SET
-- NULL rather than cascaded, so error rows survive without a place -
-- deliberate, an error is worth keeping even once its place is gone.
--
-- Sensors re-register on next contact and get NEW sensorIDs and NEW
-- groupIDs, so every place changes colour on the dashboard.
--
-- Uncomment to use. Stop the Pis first.
-- ----------------------------------------------------------------------------

-- DELETE FROM SensorGroup;
-- DELETE FROM sensor;


-- ----------------------------------------------------------------------------
-- LEVEL 3 - full device reset
--
-- Cascades through sensor, actuator and both kinds of group to every reading
-- and every actuator log row, plus deviceevent, devicesession, devicestatus
-- and deviceOSHistory. Each Pi re-registers from its existing device_uuid.txt
-- with a new deviceID. Actuator Pis included: remove mist_state.json and
-- fan_state.json before restarting them, or the new log's low actionIDs read
-- as commands they have already run.
--
-- location is NOT touched. It is a lookup table, reused on re-registration,
-- and clearing it would only churn the IDs.
--
-- Uncomment to use. Stop the Pis first.
-- ----------------------------------------------------------------------------

-- DELETE FROM device;


SELECT '--- after ---' AS '';

SELECT 'sensorRecord' AS table_, COUNT(*) AS rows_ FROM sensorRecord
UNION ALL SELECT 'SensorGroup',   COUNT(*) FROM SensorGroup
UNION ALL SELECT 'GroupHistory',  COUNT(*) FROM GroupHistory
UNION ALL SELECT 'sensor',        COUNT(*) FROM sensor
UNION ALL SELECT 'device',        COUNT(*) FROM device
UNION ALL SELECT 'deviceevent',   COUNT(*) FROM deviceevent
UNION ALL SELECT 'devicesession', COUNT(*) FROM devicesession
UNION ALL SELECT 'devicestatus',  COUNT(*) FROM devicestatus
UNION ALL SELECT 'errorlog',      COUNT(*) FROM errorlog;


-- ----------------------------------------------------------------------------
-- Resetting the auto-increment counter
--
-- Only worth doing on an empty table, and only as root - TRUNCATE and
-- ALTER ... AUTO_INCREMENT both need privileges the app user does not have.
-- Cosmetic: nothing cares whether recordID starts at 1.
--
--     TRUNCATE TABLE sensorRecord;                  -- instead of the DELETE above
--     ALTER TABLE sensorRecord AUTO_INCREMENT = 1;  -- after a DELETE
--
-- TRUNCATE works on sensorRecord because no table has a foreign key pointing
-- AT it. It would fail on sensor or device for exactly that reason, so levels
-- 2 and 3 have to stay DELETEs.
-- ----------------------------------------------------------------------------
