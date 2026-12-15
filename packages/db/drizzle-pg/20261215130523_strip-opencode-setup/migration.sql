-- OpenCode gets its providers only from the Providers config, and keys live
-- in encrypted organization secrets. The strict policy schema no longer
-- accepts opencodeSetup (its op:// and pass:// references), so remove it
-- from every revision. Revision numbers stay, so editors holding the
-- current revision can save.
UPDATE runner_policy_revisions
SET policy = policy - 'opencodeSetup'
WHERE policy ? 'opencodeSetup';
