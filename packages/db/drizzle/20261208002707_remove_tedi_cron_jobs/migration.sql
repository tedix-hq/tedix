-- tedix: destructive-reviewed Work-Item: ba61d296-0477-4679-970e-c7b92b560b44
-- This column never drove execution. See the Work Item for the recovery plan.
ALTER TABLE `tedis` DROP COLUMN `cron_jobs`;
