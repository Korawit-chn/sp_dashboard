-- =====================================================================
-- Put sensors that got a new ID by accident back on their old ID   (V4)
--
--     cmd /c "mysql -u root -p < database\merge_moved_sensors.sql"
--
--     sensor 6 / group 8  ->  sensor 1 / group 1
--     sensor 5 / group 7  ->  sensor 2 / group 2
--
-- Only touches what groups 7 and 8 recorded, so old readings do not slow it
-- down. Stop the sensors on the Pi first, and set Location back in their
-- configs. Do NOT delete the UID line.
-- =====================================================================

USE `sensor_dashboard_v4`;
START TRANSACTION;

-- The readings and errors. A reading whose time the old group already has
-- stays behind and is deleted with its group below.
UPDATE IGNORE `sensorRecord` SET `groupID` = 1 WHERE `groupID` = 8;
UPDATE IGNORE `sensorRecord` SET `groupID` = 2 WHERE `groupID` = 7;
UPDATE `errorlog` SET `groupID` = 1 WHERE `groupID` = 8;
UPDATE `errorlog` SET `groupID` = 2 WHERE `groupID` = 7;

-- The UID, which is what makes the Pi get sensor 1 and 2 again.
SET @uid1 = (SELECT `sensorUUID` FROM `sensor` WHERE `sensorID` = 6);
SET @uid2 = (SELECT `sensorUUID` FROM `sensor` WHERE `sensorID` = 5);
UPDATE `sensor` SET `sensorUUID` = NULL WHERE `sensorID` IN (5, 6);
UPDATE `sensor` SET `sensorUUID` = COALESCE(@uid1, `sensorUUID`) WHERE `sensorID` = 1;
UPDATE `sensor` SET `sensorUUID` = COALESCE(@uid2, `sensorUUID`) WHERE `sensorID` = 2;

-- The new groups and sensors.
DELETE FROM `SensorGroup` WHERE `groupID` IN (7, 8);
DELETE FROM `sensor` WHERE `sensorID` IN (5, 6);

COMMIT;

-- Sensors 1 and 2 should have a UID, and 5 and 6 should be gone.
SELECT s.`sensorID`, g.`groupID`, s.`type`, l.`locationName`, s.`sensorUUID`
FROM `sensor` s
LEFT JOIN `SensorGroup` g ON g.`sensorID` = s.`sensorID`
LEFT JOIN `location` l ON l.`locationID` = g.`locationID`
ORDER BY s.`sensorID`;
