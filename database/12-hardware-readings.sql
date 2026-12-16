USE safezone;

CREATE TABLE IF NOT EXISTS hardware_latest (
  room_id INT UNSIGNED NOT NULL PRIMARY KEY,
  observed_ms BIGINT UNSIGNED NOT NULL,
  temperature DOUBLE NULL,
  humidity DOUBLE NULL,
  co2_ppm DOUBLE NULL,
  mq135_raw INT NULL,
  FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
) ENGINE=InnoDB;
