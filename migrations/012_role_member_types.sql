-- A role can be limited to some member types (Student, Staff, Corps member), e.g. general coordinators are
-- students and must not see staff at all. An empty list means every type. Like female_only, this narrows
-- every member list, count, report and record the role can open.
ALTER TABLE roles ADD COLUMN member_types JSON NULL AFTER female_only;
UPDATE roles SET member_types = JSON_ARRAY();
ALTER TABLE roles MODIFY member_types JSON NOT NULL;

-- The region's student coordinator roles (general and assistant general coordinators) see no staff.
UPDATE roles SET member_types = JSON_ARRAY('Student', 'Corps member')
 WHERE is_system = 0 AND (LOWER(label) LIKE '%general co%rdinator%');
