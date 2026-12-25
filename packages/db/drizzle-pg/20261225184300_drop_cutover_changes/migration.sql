BEGIN;
SET LOCAL lock_timeout = '2s';
-- Any remaining capture trigger must block removal of the rollback log.
DROP FUNCTION public.cutover_capture() RESTRICT;
DROP TABLE public.cutover_changes RESTRICT;
COMMIT;
