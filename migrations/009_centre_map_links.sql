-- Each fellowship centre can have a Google Maps link, shown as directions on the public page and in the dashboard.
ALTER TABLE centres ADD COLUMN map_url VARCHAR(500) NOT NULL DEFAULT '';
