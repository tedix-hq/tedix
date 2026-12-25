/**
 * Drizzle Relations v2: platform domain.
 *
 * Imported directly by the composition root; do not add a barrel.
 */

import type { D1RelationsBuilder } from "../relations";

export const platformRelations = (r: D1RelationsBuilder) => ({
	// =========================================================================
	// CONTENT
	// =========================================================================

	contentSources: {
		app: r.one.apps({
			from: r.contentSources.appId,
			to: r.apps.id,
		}),
	},
	contentSourceDocuments: {
		app: r.one.apps({
			from: r.contentSourceDocuments.appId,
			to: r.apps.id,
		}),
		source: r.one.contentSources({
			from: r.contentSourceDocuments.sourceId,
			to: r.contentSources.id,
		}),
	},

	// =========================================================================
	// CONTROL PLANE
	// =========================================================================

	runtimeProfiles: {
		organization: r.one.organizations({
			from: r.runtimeProfiles.organizationId,
			to: r.organizations.id,
		}),
		tedis: r.many.tedis({
			from: r.runtimeProfiles.id,
			to: r.tedis.runtimeProfileId,
		}),
	},

	policyPacks: {
		organization: r.one.organizations({
			from: r.policyPacks.organizationId,
			to: r.organizations.id,
		}),
		tedis: r.many.tedis({
			from: r.policyPacks.id,
			to: r.tedis.policyPackId,
		}),
	},

	workspaceTemplateSets: {
		organization: r.one.organizations({
			from: r.workspaceTemplateSets.organizationId,
			to: r.organizations.id,
		}),
		tedis: r.many.tedis({
			from: r.workspaceTemplateSets.id,
			to: r.tedis.workspaceTemplateSetId,
		}),
	},

	// =========================================================================
});
