/**
 * Drizzle Relations v2: misc domain.
 *
 * Imported directly by the composition root; do not add a barrel.
 */

import type { D1RelationsBuilder } from "../relations";

export const miscRelations = (_r: D1RelationsBuilder) => ({
	// =========================================================================
	// AUDIT EVENTS (organizationId is text, no Drizzle .references() FK)
	// =========================================================================

	auditEvents: {},

	// Tenant bundle rows are keyed by slug and have no Drizzle FK by design.
	tenantBundles: {},
	cmsSites: {},
});
