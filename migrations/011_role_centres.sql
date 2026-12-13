-- A role limited to selected centres can name those centres itself (e.g. a general coordinator over
-- 2nd Gate, Main Campus and Laje). Every account with such a role then looks after exactly these
-- centres. A role with no rows here leaves the centres to be ticked for each account under Users.
CREATE TABLE role_centres (
  role_code VARCHAR(40) NOT NULL,
  centre_id INT NOT NULL,
  PRIMARY KEY (role_code, centre_id),
  CONSTRAINT role_centres_role_fk FOREIGN KEY (role_code) REFERENCES roles (code) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT role_centres_centre_fk FOREIGN KEY (centre_id) REFERENCES centres (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
