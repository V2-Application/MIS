-- ============================================================================================
--  V2Pulse module - ROLLBACK of v2pulse_migrate.sql.                     v2pulse_rollback.sql
--
--  Removes ONLY what v2pulse_migrate.sql created: the V2PULSE_* tables and the two v2pulse
--  permissions (with any role grants of them). Nothing else is touched. Safe to run twice.
--
--  Switch the module off first (FEATURE_V2PULSE=false in ml-engine\.env, VITE_FEATURE_V2PULSE=false
--  for the frontend build) so nothing reads these tables while they go.
--
--  WARNING: favourites, recent lists, saved master views and any catalogue edits made in the app
--  are deleted with the tables. The catalogue itself can be re-imported from the V2Pulse export.
-- ============================================================================================

DELETE FROM V2RETAIL.APP_AUTH.AUTH_ROLE_PERMISSIONS
 WHERE permission_id IN (SELECT id FROM V2RETAIL.APP_AUTH.AUTH_PERMISSIONS WHERE module = 'v2pulse');
DELETE FROM V2RETAIL.APP_AUTH.AUTH_PERMISSIONS WHERE module = 'v2pulse';

DROP TABLE IF EXISTS V2RETAIL.APP_PREFS.V2PULSE_IMPORT_LOG;
DROP TABLE IF EXISTS V2RETAIL.APP_PREFS.V2PULSE_EXPLORER_VIEWS;
DROP TABLE IF EXISTS V2RETAIL.APP_PREFS.V2PULSE_MASTER_VIEW;
DROP TABLE IF EXISTS V2RETAIL.APP_PREFS.V2PULSE_RECENT;
DROP TABLE IF EXISTS V2RETAIL.APP_PREFS.V2PULSE_FAVORITE;
DROP TABLE IF EXISTS V2RETAIL.APP_PREFS.V2PULSE_ITEM;
DROP TABLE IF EXISTS V2RETAIL.APP_PREFS.V2PULSE_FOLDER;
DROP TABLE IF EXISTS V2RETAIL.APP_PREFS.V2PULSE_TREE;
DROP TABLE IF EXISTS V2RETAIL.APP_PREFS.V2PULSE_REPORT;
DROP TABLE IF EXISTS V2RETAIL.APP_PREFS.V2PULSE_MASTER;
DROP TABLE IF EXISTS V2RETAIL.APP_PREFS.V2PULSE_DASHBOARD;
DROP TABLE IF EXISTS V2RETAIL.APP_PREFS.V2PULSE_DATASET;
