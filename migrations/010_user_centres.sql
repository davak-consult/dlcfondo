-- An account can look after several fellowship centres (e.g. a general coordinator over two or three),
-- so each account's centres move from users.centre_id into their own table. Existing accounts keep
-- the centre they had. Accounts whose role covers every centre have no rows here.
CREATE TABLE user_centres (
  user_id   CHAR(36) NOT NULL,
  centre_id INT NOT NULL,
  PRIMARY KEY (user_id, centre_id),
  CONSTRAINT user_centres_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT user_centres_centre_fk FOREIGN KEY (centre_id) REFERENCES centres (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO user_centres (user_id, centre_id) SELECT id, centre_id FROM users WHERE centre_id IS NOT NULL;

ALTER TABLE users DROP FOREIGN KEY users_centre_fk;
ALTER TABLE users DROP COLUMN centre_id;

-- Role descriptions that still say "one fellowship centre" (unless the super admin has reworded them).
UPDATE roles SET description = 'Can view, add and edit members of the fellowship centres they look after.' WHERE code = 'campus_pastor' AND description = 'Can view, add and edit members of one fellowship centre.';
UPDATE roles SET description = 'Can view, add and edit female members of the fellowship centres they look after.' WHERE code = 'centre_sister' AND description = 'Can view, add and edit female members of one fellowship centre.';
