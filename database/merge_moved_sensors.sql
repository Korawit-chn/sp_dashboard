-- =====================================================================
-- Put sensors that got a new ID by accident back on their old ID   (V4)
--
--     cmd /c "mysql -u root -p < database\merge_moved_sensors.sql"
--
-- For a sensor whose Location was changed BEFORE its first start with a UID:
-- the backend could not recognise it and made a new sensor and group. This
-- moves everything the new one collected to the old one and removes the new
-- one:
--
--     sensor 6 / group 8  ->  sensor 1 / group 1
--     sensor 5 / group 7  ->  sensor 2 / group 2
--
-- Moved: readings, error log, group history, the UID and the offsets. The UID
-- is what makes the Pi get the old ID from now on.
--
-- BACK UP FIRST, and stop the sensors on the Pi:
--     mysqldump -u root -p -r before_merge.sql sensor_dashboard_v4
--     sudo systemctl stop "sensor@*" "dht22@*"        (on the Pi)
--
-- All or nothing: if a check fails it stops with a message and nothing is
-- changed. A second run stops at the first check.
-- =====================================================================

USE `sensor_dashboard_v4`;

-- Which location the sensors have afterwards:
--   'old'  the one of group 1 and 2. The Pi's configs must be set back to it.
--   'new'  the one of group 7 and 8. The Pi's configs stay as they are now.
SET @keep_location = 'old';

-- Readings that cannot be moved, because the old group already has one with
-- exactly the same time, are kept here instead of being lost.
CREATE TABLE IF NOT EXISTS `merge_leftover` LIKE `sensorRecord`;

DROP PROCEDURE IF EXISTS `_merge_sensor`;
DELIMITER //
CREATE PROCEDURE `_merge_sensor`(
  IN p_new_sensor INT, IN p_new_group INT, IN p_old_sensor INT, IN p_old_group INT)
BEGIN
  DECLARE v_text   VARCHAR(128);
  DECLARE v_uuid   CHAR(36);
  DECLARE v_device INT;

  IF @keep_location NOT IN ('old', 'new') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '@keep_location must be old or new';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM `SensorGroup`
                 WHERE `groupID` = p_new_group AND `sensorID` = p_new_sensor) THEN
    SET v_text = CONCAT('group ', p_new_group, ' is not sensor ', p_new_sensor,
                        ' - already merged, or a wrong number. Nothing changed');
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = v_text;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM `SensorGroup`
                 WHERE `groupID` = p_old_group AND `sensorID` = p_old_sensor) THEN
    SET v_text = CONCAT('group ', p_old_group, ' is not sensor ', p_old_sensor,
                        ' - wrong number. Nothing changed');
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = v_text;
  END IF;

  IF (SELECT `type` FROM `sensor` WHERE `sensorID` = p_new_sensor)
     <> (SELECT `type` FROM `sensor` WHERE `sensorID` = p_old_sensor) THEN
    SET v_text = CONCAT('sensor ', p_new_sensor, ' and sensor ', p_old_sensor,
                        ' are different types. Nothing changed');
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = v_text;
  END IF;

  -- Removing the sensor would delete the readings of any other group it has.
  IF EXISTS (SELECT 1 FROM `SensorGroup`
             WHERE `sensorID` = p_new_sensor AND `groupID` <> p_new_group) THEN
    SET v_text = CONCAT('sensor ', p_new_sensor,
                        ' also has another group. Nothing changed');
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = v_text;
  END IF;

  SELECT `sensorUUID`, `deviceID` INTO v_uuid, v_device
  FROM `sensor` WHERE `sensorID` = p_new_sensor;

  -- Readings. IGNORE skips those whose time the old group already has.
  UPDATE IGNORE `sensorRecord` SET `groupID` = p_old_group WHERE `groupID` = p_new_group;
  INSERT INTO `merge_leftover` SELECT * FROM `sensorRecord` WHERE `groupID` = p_new_group;

  UPDATE `errorlog`     SET `groupID` = p_old_group WHERE `groupID` = p_new_group;
  UPDATE `GroupHistory` SET `groupID` = p_old_group WHERE `groupID` = p_new_group;
  UPDATE `GroupHistory` SET `oldSensorID` = p_old_sensor WHERE `oldSensorID` = p_new_sensor;
  UPDATE `GroupHistory` SET `newSensorID` = p_old_sensor WHERE `newSensorID` = p_new_sensor;

  -- Offsets, only if some were set on the new one.
  UPDATE `sensor` o JOIN `sensor` n ON n.`sensorID` = p_new_sensor
  SET o.`tempOffset`      = n.`tempOffset`,
      o.`humidityOffset`  = n.`humidityOffset`,
      o.`windspeedOffset` = n.`windspeedOffset`,
      o.`windDirOffset`   = n.`windDirOffset`,
      o.`appliedAt`       = n.`appliedAt`,
      o.`appliedBy`       = n.`appliedBy`,
      o.`notes`           = CONCAT_WS('\n', o.`notes`, n.`notes`)
  WHERE o.`sensorID` = p_old_sensor AND n.`appliedAt` IS NOT NULL;

  -- The old group is the sensor's place again, on the Pi that has it now.
  UPDATE `SensorGroup` SET `isCurrent` = 0 WHERE `sensorID` = p_old_sensor;
  UPDATE `SensorGroup` o JOIN `SensorGroup` n ON n.`groupID` = p_new_group
  SET o.`isCurrent`  = 1,
      o.`deviceID`   = v_device,
      o.`locationID` = IF(@keep_location = 'new', n.`locationID`, o.`locationID`)
  WHERE o.`groupID` = p_old_group;

  DELETE FROM `SensorGroup` WHERE `groupID`  = p_new_group;
  DELETE FROM `sensor`      WHERE `sensorID` = p_new_sensor;

  UPDATE `sensor`
  SET `sensorUUID` = COALESCE(v_uuid, `sensorUUID`), `deviceID` = v_device
  WHERE `sensorID` = p_old_sensor;
END//
DELIMITER ;

SELECT 'BEFORE' AS state, g.`groupID`, g.`sensorID`, s.`type`, l.`locationName`, s.`sensorUUID`,
       (SELECT COUNT(*) FROM `sensorRecord` r WHERE r.`groupID` = g.`groupID`) AS readings
FROM `SensorGroup` g JOIN `sensor` s ON s.`sensorID` = g.`sensorID`
LEFT JOIN `location` l ON l.`locationID` = g.`locationID`
ORDER BY g.`groupID`;

START TRANSACTION;
--                   new sensor, new group, old sensor, old group
CALL `_merge_sensor`(6,          8,         1,          1);
CALL `_merge_sensor`(5,          7,         2,          2);
COMMIT;

DROP PROCEDURE `_merge_sensor`;

-- `locationName` is what `Location:` must say in that sensor's config file.
SELECT 'AFTER' AS state, g.`groupID`, g.`sensorID`, s.`type`, l.`locationName`, s.`sensorUUID`,
       (SELECT COUNT(*) FROM `sensorRecord` r WHERE r.`groupID` = g.`groupID`) AS readings
FROM `SensorGroup` g JOIN `sensor` s ON s.`sensorID` = g.`sensorID`
LEFT JOIN `location` l ON l.`locationID` = g.`locationID`
ORDER BY g.`groupID`;

-- 0 is normal. Any others are in the table merge_leftover.
SELECT COUNT(*) AS readings_not_moved FROM `merge_leftover`;
