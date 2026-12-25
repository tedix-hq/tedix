import { MACHINE_STATE_SCHEMA } from "./organization-machine-schema";

export const INTERACTION_STORE_SCHEMA = `
${MACHINE_STATE_SCHEMA}
-- Leftovers of a removed trial.
DROP INDEX IF EXISTS dispatch_shadow_due_time;
DROP INDEX IF EXISTS dispatch_shadow_reservation_pool;
DROP TABLE IF EXISTS dispatch_shadow_snapshot;
DROP TABLE IF EXISTS dispatch_shadow_work;
DROP TABLE IF EXISTS dispatch_shadow_due;
DROP TABLE IF EXISTS dispatch_shadow_pool;
DROP TABLE IF EXISTS dispatch_shadow_reservation;
`;
