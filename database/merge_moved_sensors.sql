-- =====================================================================
-- Put sensors that got a new ID by accident back on their old ID   (V4)
--
--     cmd /c "mysql -u root -p < database\merge_moved_sensors.sql"
--
--     sensor 6 / group 8  ->  sensor 1 / group 1
--     sensor 5 / group 7  ->  sensor 2 / group 2
--
-- DELETES every reading in groups 7 and 8. Those of groups 1 and 2 are not
-- touched. Stop the sensors on the Pi first, and set Location back in their
-- configs. Do NOT delete the UID line.
-- =====================================================================

USE `sensor_dashboard_v4`;

SET @uid1 = (SELECT `sensorUUID` FROM `sensor` WHERE `sensorID` = 6);
SET @uid2 = (SELECT `sensorUUID` FROM `sensor` WHERE `sensorID` = 5);

START TRANSACTION;

DELETE FROM `sensorRecord` WHERE `groupID`  IN (7, 8);
DELETE FROM `errorlog`     WHERE `groupID`  IN (7, 8);
DELETE FROM `SensorGroup`  WHERE `groupID`  IN (7, 8);
DELETE FROM `sensor`       WHERE `sensorID` IN (5, 6);

-- The UID is what makes the Pi get sensor 1 and 2 again.
UPDATE `sensor` SET `sensorUUID` = COALESCE(@uid1, `sensorUUID`) WHERE `sensorID` = 1;
UPDATE `sensor` SET `sensorUUID` = COALESCE(@uid2, `sensorUUID`) WHERE `sensorID` = 2;

COMMIT;

-- Sensors 1 and 2 should have a UID, and 5 and 6 should be gone.
SELECT s.`sensorID`, g.`groupID`, s.`type`, l.`locationName`, s.`sensorUUID`
FROM `sensor` s
LEFT JOIN `SensorGroup` g ON g.`sensorID` = s.`sensorID`
LEFT JOIN `location` l ON l.`locationID` = g.`locationID`
ORDER BY s.`sensorID`;
