-- =====================================================================
-- sensor_dashboard_v4: schema only (no data), built from the new ER diagram
-- MySQL 8.0.19 or newer.  Run the whole file at once (Ctrl+Shift+Enter), or:
--
--     mysql -u root -p < database/Database_v4.sql
--
-- IT DROPS THE DATABASE FIRST. Re-running it recreates sensor_dashboard_v4
-- empty, so run it for the first build only. Once V4 holds readings, never
-- run it again. It does not touch sensor_dashboard_v3_6.
--
-- AFTER RUNNING IT:
--   1. Grant the backend's user (it has data rights only, not DDL):
--        GRANT SELECT, INSERT, UPDATE, DELETE
--          ON sensor_dashboard_v4.* TO 'seniordashboard'@'%';
--        FLUSH PRIVILEGES;
--   2. Optional: copy the v3.6 data across with database/migrate_v3.6_to_v4.sql.
--   3. Set DB_NAME=sensor_dashboard_v4 in dashboard/backend/.env and restart
--      the backend. The Pis re-register by themselves (they get a 409 for
--      their old IDs and register again); restarting them is faster.
--
-- The design is in docs/plans/v4Plan.md. In short: a GROUP is a place
-- ("the DHT22 in Inside Dome 1") and a sensor/actuator row is the hardware
-- currently filling it. Readings, errors and actuator logs hang off the group,
-- so swapping hardware keeps the place's history in one piece.
--
-- CHANGED from "Senior Database V4.sql" (each change is marked CHANGED below):
--   * sensorRecord: `datetime` (the time the reading was TAKEN) is back, and
--     UNIQUE (groupID, datetime) makes upload retries exactly-once again
--   * actuatorlog: triggerSource gains 'RESPONSE', plus responseTo and
--     timeConfidence, and recordedAt keeps fractions of a second
--   * sensor.sensorUUID and SensorGroup.isCurrent (M010): several sensors of
--     one type at one location, each with its own ID
--   * two indexes swapped for the ones the backend's queries actually use
--   * seed rows (one samplingconfig default, the version stamp) and a report
--
-- Matches the NEWEST ER diagram (sensor and actuator have no locationID;
-- SensorGroup / ActuatorGroup carry locationID as a real foreign key;
-- errorlog links to SensorGroup through groupID).
-- Differences from the picture:
--   * typos fixed: occuredAt -> occurredAt, createAt -> createdAt, updateAt -> updatedAt
--   * history tables got their own primary key (historyID); a group ID cannot be
--     the primary key of a history table, because one group has many history rows
--   * the old UNIQUE keys on sensor / actuator used locationID, which is gone, so they are now plain indexes
--   * sensorRecord has no reading-time column in the picture; see the note there
-- =====================================================================
DROP DATABASE IF EXISTS `sensor_dashboard_v4`;
CREATE DATABASE `sensor_dashboard_v4`
  DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
USE `sensor_dashboard_v4`;

-- ---------------------------------------------------------------------
-- Shared and system
-- ---------------------------------------------------------------------
CREATE TABLE `location` (
  `locationID`   INT          NOT NULL AUTO_INCREMENT,
  `locationName` VARCHAR(100) NOT NULL,
  `description`  VARCHAR(255) DEFAULT NULL,
  `createdAt`    TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`locationID`),
  UNIQUE KEY `uq_location_name` (`locationName`)
) ENGINE=InnoDB;

CREATE TABLE `samplingconfig` (
  `configID`      INT          NOT NULL AUTO_INCREMENT,
  `periodSeconds` INT          NOT NULL DEFAULT 5,
  `sendSeconds`   INT          NOT NULL DEFAULT 60,
  `effectiveFrom` BIGINT       NOT NULL,
  `active`        TINYINT(1)   NOT NULL DEFAULT 1,
  `note`          VARCHAR(255) DEFAULT NULL,
  `createdAt`     TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`configID`)
) ENGINE=InnoDB;

CREATE TABLE `schemaversion` (
  `migrationID` VARCHAR(16)  NOT NULL,
  `description` VARCHAR(255) NOT NULL,
  `appliedAt`   TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`migrationID`)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Device tracking
-- ---------------------------------------------------------------------
CREATE TABLE `device` (
  `deviceID`    INT          NOT NULL AUTO_INCREMENT,
  `locationID`  INT          DEFAULT NULL,
  `deviceUUID`  CHAR(36)     NOT NULL,
  `devicename`  VARCHAR(100) DEFAULT NULL,
  `description` VARCHAR(255) DEFAULT NULL,
  `createdAt`   TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP,
  `osVersion`   VARCHAR(50)  DEFAULT NULL,
  `lastUpdate`  TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`deviceID`),
  UNIQUE KEY `uq_device_uuid` (`deviceUUID`),
  KEY `idx_device_location` (`locationID`),
  CONSTRAINT `fk_device_location` FOREIGN KEY (`locationID`)
    REFERENCES `location` (`locationID`) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE `deviceOSHistory` (
  `historyID`  BIGINT      NOT NULL AUTO_INCREMENT,
  `deviceID`   INT         NOT NULL,
  `oldVersion` VARCHAR(50) DEFAULT NULL,
  `newVersion` VARCHAR(50) DEFAULT NULL,
  `updatedAt`  TIMESTAMP   NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`historyID`),
  KEY `idx_osh_device` (`deviceID`),
  CONSTRAINT `fk_osh_device` FOREIGN KEY (`deviceID`)
    REFERENCES `device` (`deviceID`) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE `devicestatus` (
  `deviceID`         INT          NOT NULL,
  `connectionStatus` ENUM('ONLINE','OFFLINE','UNKNOWN') DEFAULT 'UNKNOWN',
  `lastHeartbeat`    TIMESTAMP    NULL DEFAULT NULL,
  `bootID`           CHAR(36)     DEFAULT NULL,
  `bootAt`           TIMESTAMP(6) NULL DEFAULT NULL,
  `lastSyncAt`       TIMESTAMP(6) NULL DEFAULT NULL,
  `lastSyncOffsetMs` INT          DEFAULT NULL,
  `lastSyncRttMs`    INT          DEFAULT NULL,
  `updatedAt`        TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`deviceID`),
  CONSTRAINT `fk_device_status_device` FOREIGN KEY (`deviceID`)
    REFERENCES `device` (`deviceID`) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE `deviceevent` (
  `eventID`    BIGINT       NOT NULL AUTO_INCREMENT,
  `deviceID`   INT          DEFAULT NULL,
  `eventType`  ENUM('BOOT','ONLINE','OFFLINE','SHUTDOWN','SERVER_START') NOT NULL,
  `occurredAt` TIMESTAMP(6) NOT NULL,
  `detectedAt` TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `bootID`     CHAR(36)     DEFAULT NULL,
  `source`     ENUM('HEARTBEAT','BOOT_REPORT','WATCHDOG','BACKLOG_GAP','SHUTDOWN_HOOK') NOT NULL,
  `detail`     VARCHAR(255) DEFAULT NULL,
  PRIMARY KEY (`eventID`),
  KEY `idx_event_device` (`deviceID`),
  CONSTRAINT `fk_device_event_device` FOREIGN KEY (`deviceID`)
    REFERENCES `device` (`deviceID`) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE `devicesession` (
  `sessionID`       BIGINT       NOT NULL AUTO_INCREMENT,
  `deviceID`        INT          NOT NULL,
  `bootID`          CHAR(36)     DEFAULT NULL,
  `startedAt`       TIMESTAMP(6) NOT NULL,
  `endedAt`         TIMESTAMP(6) NULL DEFAULT NULL,
  `endReason`       ENUM('POWER_LOSS','SHUTDOWN','UNKNOWN') DEFAULT NULL,
  `endAccuracy`     ENUM('SHUTDOWN_HOOK','BACKLOG_GAP','WATCHDOG','UNKNOWN') DEFAULT NULL,
  `durationSeconds` INT GENERATED ALWAYS AS (TIMESTAMPDIFF(SECOND, `startedAt`, `endedAt`)) VIRTUAL,
  PRIMARY KEY (`sessionID`),
  UNIQUE KEY `uq_device_session_boot` (`deviceID`,`bootID`),
  CONSTRAINT `fk_device_session_device` FOREIGN KEY (`deviceID`)
    REFERENCES `device` (`deviceID`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Sensor side
-- ---------------------------------------------------------------------
CREATE TABLE `sensor` (
  `sensorID`          INT          NOT NULL AUTO_INCREMENT,
  -- CHANGED: added (M010). The UID in the sensor's config file on its Pi; it
  -- decides which sensorID that sensor gets. NULL until its Pi sends one.
  `sensorUUID`        CHAR(36)     DEFAULT NULL,
  `deviceID`          INT          NOT NULL,
  `type`              VARCHAR(50)  NOT NULL,
  `sensorDescription` TEXT,
  `tempOffset`        DECIMAL(5,2) DEFAULT 0.00,
  `humidityOffset`    DECIMAL(5,2) DEFAULT 0.00,
  `windspeedOffset`   DECIMAL(5,2) DEFAULT 0.00,
  `windDirOffset`     INT          DEFAULT 0,
  `appliedAt`         TIMESTAMP    NULL DEFAULT NULL,
  `appliedBy`         VARCHAR(100) DEFAULT NULL,
  `notes`             TEXT,
  `createdAt`         TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`sensorID`),
  UNIQUE KEY `uq_sensor_uuid` (`sensorUUID`),
  KEY `idx_sensor_device` (`deviceID`),
  CONSTRAINT `fk_sensor_device` FOREIGN KEY (`deviceID`)
    REFERENCES `device` (`deviceID`) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE `SensorGroup` (
  `groupID`    INT       NOT NULL AUTO_INCREMENT,
  `sensorID`   INT       NOT NULL,
  `deviceID`   INT       NOT NULL,
  `locationID` INT       DEFAULT NULL,
  -- CHANGED: added (M010). 0 for a place its sensor has been moved away from,
  -- so a sensor with several places has one that counts as "now".
  `isCurrent`  TINYINT(1) NOT NULL DEFAULT 1,
  `lastUpdate` TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`groupID`),
  KEY `idx_sg_sensor` (`sensorID`),
  KEY `idx_sg_device` (`deviceID`),
  KEY `idx_sg_location` (`locationID`),
  CONSTRAINT `fk_sg_sensor` FOREIGN KEY (`sensorID`)
    REFERENCES `sensor` (`sensorID`) ON DELETE CASCADE,
  CONSTRAINT `fk_sg_device` FOREIGN KEY (`deviceID`)
    REFERENCES `device` (`deviceID`) ON DELETE CASCADE,
  CONSTRAINT `fk_sg_location` FOREIGN KEY (`locationID`)
    REFERENCES `location` (`locationID`) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE `GroupHistory` (
  `historyID`   BIGINT    NOT NULL AUTO_INCREMENT,
  `groupID`     INT       NOT NULL,
  `oldSensorID` INT       DEFAULT NULL,
  `newSensorID` INT       DEFAULT NULL,
  `updatedAt`   TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`historyID`),
  KEY `idx_gh_group` (`groupID`),
  CONSTRAINT `fk_gh_group` FOREIGN KEY (`groupID`)
    REFERENCES `SensorGroup` (`groupID`) ON DELETE CASCADE,
  CONSTRAINT `fk_gh_old_sensor` FOREIGN KEY (`oldSensorID`)
    REFERENCES `sensor` (`sensorID`) ON DELETE SET NULL,
  CONSTRAINT `fk_gh_new_sensor` FOREIGN KEY (`newSensorID`)
    REFERENCES `sensor` (`sensorID`) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE `sensorRecord` (
  `recordID`       BIGINT       NOT NULL AUTO_INCREMENT,
  `groupID`        INT          NOT NULL,
  `temperature`    DECIMAL(5,2) DEFAULT NULL,
  `humidity`       DECIMAL(5,2) DEFAULT NULL,
  `windspeed`      DECIMAL(5,2) DEFAULT NULL,
  `windDirection`  INT          DEFAULT NULL,
  `VPD`            DECIMAL(6,2) DEFAULT NULL,
  `weather`        VARCHAR(50)  DEFAULT NULL,
  `timeConfidence` ENUM('SYNCED','CORRECTED','ESTIMATED','UNKNOWN') NOT NULL DEFAULT 'UNKNOWN',
  `tickJitterMs`   INT          DEFAULT NULL,
  `readLatencyMs`  INT          DEFAULT NULL,
  `queueDelayMs`   INT          DEFAULT NULL,
  `syncRttMs`      INT          DEFAULT NULL,
  -- When the row reached the database. NOT the reading time: a Pi that was
  -- offline uploads its backlog hours later.
  `recordedAt`     TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  -- CHANGED: un-commented. The tick the reading was TAKEN, from the Pi.
  -- /api/logs draws and filters on it, and recordedAt - datetime is the
  -- end-to-end latency (timeSyncPlan.md).
  `datetime`       TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`recordID`),
  -- CHANGED: added. Ticks are deterministic, so this is what makes an upload
  -- retry exactly-once: the Pi re-sends a batch until it gets a 200, and the
  -- backend absorbs the replay with ON DUPLICATE KEY UPDATE. Without it every
  -- retried batch would store its readings twice. Keyed on the GROUP because a
  -- place takes one reading per tick whichever sensor is fitted.
  UNIQUE KEY `uq_record_reading` (`groupID`,`datetime`),
  -- CHANGED: was idx_record_group_time (groupID, recordedAt). /api/logs asks
  -- for a time window across every group, on datetime; nothing reads by
  -- recordedAt. The unique key above already serves "one group over time".
  KEY `idx_record_datetime` (`datetime`),
  CONSTRAINT `fk_record_group` FOREIGN KEY (`groupID`)
    REFERENCES `SensorGroup` (`groupID`) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE `errorlog` (
  `errorID`        BIGINT       NOT NULL AUTO_INCREMENT,
  `groupID`        INT          DEFAULT NULL,
  `errorType`      VARCHAR(50)  DEFAULT NULL,
  `errorMessage`   TEXT,
  `severity`       ENUM('LOW','MEDIUM','HIGH','CRITICAL') DEFAULT 'LOW',
  `occurredAt`     TIMESTAMP    NULL DEFAULT NULL,
  `timeConfidence` ENUM('SYNCED','CORRECTED','ESTIMATED','UNKNOWN') NOT NULL DEFAULT 'UNKNOWN',
  `createdAt`      TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`errorID`),
  KEY `idx_error_group` (`groupID`),
  CONSTRAINT `fk_error_group` FOREIGN KEY (`groupID`)
    REFERENCES `SensorGroup` (`groupID`) ON DELETE SET NULL
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Actuator side
-- ---------------------------------------------------------------------
CREATE TABLE `actuator` (
  `actuatorID`          INT          NOT NULL AUTO_INCREMENT,
  `deviceID`            INT          NOT NULL,
  `type`                VARCHAR(50)  NOT NULL,
  `actuatorName`        VARCHAR(100) DEFAULT NULL,
  `actuatordescription` TEXT,
  `status`              ENUM('ON','OFF','IDLE') DEFAULT 'IDLE',
  `statusUpdatedAt`     TIMESTAMP    NULL DEFAULT NULL,
  `isActive`            TINYINT(1)   DEFAULT 1,
  `createdAt`           TIMESTAMP    NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`actuatorID`),
  KEY `idx_actuator_device` (`deviceID`),
  CONSTRAINT `fk_actuator_device` FOREIGN KEY (`deviceID`)
    REFERENCES `device` (`deviceID`) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE `ActuatorGroup` (
  `groupID`    INT       NOT NULL AUTO_INCREMENT,
  `actuatorID` INT       NOT NULL,
  `deviceID`   INT       NOT NULL,
  `locationID` INT       DEFAULT NULL,
  `lastUpdate` TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`groupID`),
  KEY `idx_ag_actuator` (`actuatorID`),
  KEY `idx_ag_device` (`deviceID`),
  KEY `idx_ag_location` (`locationID`),
  CONSTRAINT `fk_ag_actuator` FOREIGN KEY (`actuatorID`)
    REFERENCES `actuator` (`actuatorID`) ON DELETE CASCADE,
  CONSTRAINT `fk_ag_device` FOREIGN KEY (`deviceID`)
    REFERENCES `device` (`deviceID`) ON DELETE CASCADE,
  CONSTRAINT `fk_ag_location` FOREIGN KEY (`locationID`)
    REFERENCES `location` (`locationID`) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE `ActuatorGroupHistory` (
  `historyID`     BIGINT    NOT NULL AUTO_INCREMENT,
  `groupID`       INT       NOT NULL,
  `oldActuatorID` INT       DEFAULT NULL,
  `newActuatorID` INT       DEFAULT NULL,
  `updatedAt`     TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`historyID`),
  KEY `idx_agh_group` (`groupID`),
  CONSTRAINT `fk_agh_group` FOREIGN KEY (`groupID`)
    REFERENCES `ActuatorGroup` (`groupID`) ON DELETE CASCADE,
  CONSTRAINT `fk_agh_old_actuator` FOREIGN KEY (`oldActuatorID`)
    REFERENCES `actuator` (`actuatorID`) ON DELETE SET NULL,
  CONSTRAINT `fk_agh_new_actuator` FOREIGN KEY (`newActuatorID`)
    REFERENCES `actuator` (`actuatorID`) ON DELETE SET NULL
) ENGINE=InnoDB;

-- One table, four kinds of row, two writers:
--   MANUAL, AUTOMATION  commands, from the dashboard or a future rule. The
--                       Pi's poll serves the newest of these as its command.
--   SYSTEM              the fan's old 15 s telemetry. No longer written: the
--                       fan reports only on a change now. Old rows keep it.
--   RESPONSE            the Pi saying "the hardware changed at this moment",
--                       one row per change (docs/plans/v4Plan.md section 3.5).
--                       A fan's carries its duty, pulseCount and rpm, measured
--                       after the change; a fan stall is one too.
-- recordedAt is when the row's event happened: the request for a command, the
-- Pi's own clock for a RESPONSE.
CREATE TABLE `actuatorlog` (
  `actionID`        BIGINT       NOT NULL AUTO_INCREMENT,
  `groupID`         INT          NOT NULL,
  `action`          ENUM('ON','OFF','SET_SPEED') NOT NULL,
  `pwmDutyPercent`  DECIMAL(5,2) DEFAULT NULL,
  `durationSeconds` INT          DEFAULT NULL,
  `pulseCount`      INT          DEFAULT NULL,
  `rpm`             INT          DEFAULT NULL,
  -- CHANGED: 'RESPONSE' added. Not 'AUTOMATION': the Pi's poll serves
  -- AUTOMATION rows as commands, so it would re-execute its own report.
  `triggerSource`   ENUM('MANUAL','AUTOMATION','SYSTEM','RESPONSE') DEFAULT NULL,
  -- CHANGED: added. The command a RESPONSE carried out. NULL when the Pi acted
  -- on its own: a timer ending, startup, shutdown. A command that no RESPONSE
  -- points at never ran (it was superseded before the Pi polled).
  `responseTo`      BIGINT       DEFAULT NULL,
  -- CHANGED: added. RESPONSE rows only: whether the Pi's clock was synced when
  -- it stamped recordedAt. Same values as sensorRecord.timeConfidence.
  `timeConfidence`  ENUM('SYNCED','CORRECTED','ESTIMATED','UNKNOWN') DEFAULT NULL,
  -- CHANGED: TIMESTAMP(6), was TIMESTAMP. With whole seconds the delay from
  -- command to switch cannot be measured, and two events in one second would
  -- collide on uq_actlog_event.
  `recordedAt`      TIMESTAMP(6) NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`actionID`),
  -- CHANGED: was idx_actlog_group_time (groupID, recordedAt). The Pi's command
  -- poll (WHERE groupID = ? ... ORDER BY actionID DESC LIMIT 1) and the panel's
  -- "latest row" lookups all go by actionID.
  KEY `idx_actlog_lookup` (`groupID`,`actionID`),
  -- CHANGED: added. A RESPONSE is re-sent until the backend answers 200, with
  -- the same Pi timestamp each time, so a retry lands on this key and is a
  -- no-op instead of a second row.
  UNIQUE KEY `uq_actlog_event` (`groupID`,`triggerSource`,`recordedAt`),
  KEY `idx_actlog_response` (`responseTo`),
  CONSTRAINT `fk_actlog_group` FOREIGN KEY (`groupID`)
    REFERENCES `ActuatorGroup` (`groupID`) ON DELETE CASCADE,
  CONSTRAINT `fk_actlog_response` FOREIGN KEY (`responseTo`)
    REFERENCES `actuatorlog` (`actionID`) ON DELETE SET NULL
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Seed data. Hardware, places and locations are NOT seeded: they are created
-- by /api/registerSensor and /api/registerActuator on first contact.
-- ---------------------------------------------------------------------

-- samplingconfig is append-only and the backend reads the newest row, so this
-- must be the only row in a new database. 5 s sampling, 60 s uploads.
INSERT INTO `samplingconfig` (`periodSeconds`, `sendSeconds`, `effectiveFrom`, `active`, `note`)
VALUES (5, 60, 0, 1, 'initial default');

-- The version stamp. M001-M007 are the v3 history this schema already
-- contains; M008 is V4 itself.
INSERT INTO `schemaversion` (`migrationID`, `description`) VALUES
  ('M001', 'SensorLog time-confidence and latency instrumentation'),
  ('M002', 'DeviceStatus boot tracking and clock health'),
  ('M003', 'v3af actuator rework - schema in section 1, no in-place path'),
  ('M004', 'Mist maker: run durations, rule locations, command-poll index'),
  ('M005', 'Device-only liveness: ActuatorStatus dropped, Actuator.deviceID FK, dead DeviceStatus columns removed'),
  ('M006', 'SamplingConfig.sendSeconds: upload interval, separate from the sampling period'),
  ('M007', 'Location.locationName and SensorType.sensorType UNIQUE - findOrCreate() upserts need a key to collide on'),
  ('M008', 'V4: sensor/actuator groups are places, RESPONSE rows in actuatorlog'),
  ('M010', 'Sensor UID: sensor.sensorUUID and SensorGroup.isCurrent');

-- ---------------------------------------------------------------------
-- Check: should list 17 tables and 23 foreign keys
-- (22 from the ER diagram + fk_actlog_response)
-- ---------------------------------------------------------------------
SELECT
  (SELECT COUNT(*) FROM information_schema.tables
    WHERE table_schema = 'sensor_dashboard_v4')                AS tables_created,
  (SELECT COUNT(*) FROM information_schema.table_constraints
    WHERE table_schema = 'sensor_dashboard_v4'
      AND constraint_type = 'FOREIGN KEY')                     AS foreign_keys;