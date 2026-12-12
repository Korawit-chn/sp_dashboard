-- =====================================================================
-- Move the actuators and their Pi from one location to another   (V4)
--
--     cmd /c "mysql -u root -p < database\change_actuator_location.sql"
--
-- Adds the new location, then moves to it:
--   * every actuator (mist maker, fan) now at the old location
--   * the Pi of each moved actuator, and any Pi that is at the old location
--
-- Sensors are NOT moved. Groups, actuators and logs keep their IDs, so the
-- history on the dashboard continues.
--
-- ORDER: stop mist, fan and device-agent on the Pi, run this, change the
-- location in config.txt, config_fan.txt and config_device.txt, start them
-- again. If the Pi starts with the new location BEFORE this has run, the
-- backend makes a new actuator there and the old history stays behind.
--
-- Safe to run twice: the second time changes nothing.
-- =====================================================================

USE `sensor_dashboard_v4`;
SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci;

-- The two names. They must be spelled exactly as in the Pi's config files.
SET @old_name = 'Inside Box 1';
SET @new_name = 'Box 1';

START TRANSACTION;

-- 1. Add the new location, if it is not there yet.
INSERT INTO `location` (`locationName`)
SELECT @new_name FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM `location` WHERE `locationName` = @new_name);

SET @old_id = (SELECT `locationID` FROM `location` WHERE `locationName` = @old_name);
SET @new_id = (SELECT `locationID` FROM `location` WHERE `locationName` = @new_name);

-- 2. Move the actuators. One whose type is already at the new location is left
--    where it is: two places of one type at one location would be mixed up.
UPDATE `ActuatorGroup` g
JOIN `actuator` a ON a.`actuatorID` = g.`actuatorID`
LEFT JOIN (
  SELECT DISTINCT a2.`type`
  FROM `ActuatorGroup` g2
  JOIN `actuator` a2 ON a2.`actuatorID` = g2.`actuatorID`
  WHERE g2.`locationID` = @new_id
) taken ON taken.`type` = a.`type`
SET g.`locationID` = @new_id
WHERE g.`locationID` = @old_id AND taken.`type` IS NULL;

-- 3. Move the Pi itself.
UPDATE `device` d
SET d.`locationID` = @new_id
WHERE d.`locationID` = @old_id
   OR (d.`locationID` IS NULL AND EXISTS (
        SELECT 1 FROM `ActuatorGroup` g
        WHERE g.`deviceID` = d.`deviceID` AND g.`locationID` = @new_id));

COMMIT;

-- Check. old_location_id is NULL if the old name is not in this database.
SELECT @old_name AS old_location, @old_id AS old_location_id,
       @new_name AS new_location, @new_id AS new_location_id;

-- Should be empty. A row here was NOT moved, because the new location already
-- has an actuator of that type.
SELECT g.`groupID` AS not_moved_groupID, a.`type`
FROM `ActuatorGroup` g
JOIN `actuator` a ON a.`actuatorID` = g.`actuatorID`
WHERE g.`locationID` = @old_id;

-- Where every actuator and its Pi are now.
SELECT g.`groupID`, g.`actuatorID`, a.`type`, l.`locationName` AS actuator_location,
       d.`deviceID`, d.`devicename`, dl.`locationName` AS pi_location
FROM `ActuatorGroup` g
JOIN `actuator` a  ON a.`actuatorID`  = g.`actuatorID`
JOIN `device` d    ON d.`deviceID`    = g.`deviceID`
LEFT JOIN `location` l  ON l.`locationID`  = g.`locationID`
LEFT JOIN `location` dl ON dl.`locationID` = d.`locationID`
ORDER BY g.`groupID`;
