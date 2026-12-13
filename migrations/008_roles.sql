-- Roles become records the super admin manages: what each role may do (permissions), which centres it
-- covers (regional or one centre), whether it is limited to female members, and which member details it
-- may not see (hidden_fields). permissions and hidden_fields are JSON arrays of keys.
-- The four existing roles keep exactly the access they had before.
CREATE TABLE roles (
  code          VARCHAR(40) NOT NULL PRIMARY KEY,
  label         VARCHAR(80) NOT NULL UNIQUE,
  description   VARCHAR(300) NOT NULL DEFAULT '',
  regional      TINYINT(1) NOT NULL DEFAULT 0,
  female_only   TINYINT(1) NOT NULL DEFAULT 0,
  permissions   TEXT NOT NULL,
  hidden_fields TEXT NOT NULL,
  is_system     TINYINT(1) NOT NULL DEFAULT 0,
  created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO roles (code, label, description, regional, female_only, permissions, hidden_fields, is_system) VALUES
  ('super_admin', 'Super admin', 'Full access to everything, including defining roles and what each role can see.', 1, 0,
   '["members.add","members.edit","members.remove","registrations.approve","reports.export","centres.manage","users.manage","audit.view","roles.manage"]', '[]', 1),
  ('regional_admin', 'Regional admin', 'Full access to every centre, user accounts and the audit log.', 1, 0,
   '["members.add","members.edit","members.remove","registrations.approve","reports.export","centres.manage","users.manage","audit.view"]', '[]', 0),
  ('campus_pastor', 'Campus pastor', 'Can view, add and edit members of one fellowship centre.', 0, 0,
   '["members.add","members.edit","members.remove","registrations.approve","reports.export"]', '[]', 0),
  ('centre_sister', 'Centre sisters’ coordinator', 'Can view, add and edit female members of one fellowship centre.', 0, 1,
   '["members.add","members.edit","members.remove","registrations.approve","reports.export"]', '[]', 0),
  ('regional_sister', 'Regional sisters’ coordinator', 'Can view, add and edit female members in every centre of the region.', 1, 1,
   '["members.add","members.edit","members.remove","registrations.approve","reports.export"]', '[]', 0);

-- Which roles exist, and which need a centre, is now checked against this table by the server.
ALTER TABLE users DROP CONSTRAINT users_role_check;
ALTER TABLE users DROP CONSTRAINT centre_roles_need_centre;
ALTER TABLE users MODIFY role VARCHAR(40) NOT NULL;
ALTER TABLE users ADD CONSTRAINT users_role_fk FOREIGN KEY (role) REFERENCES roles (code);
