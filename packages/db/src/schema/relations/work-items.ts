/**
 * Drizzle Relations v2: work-items domain.
 *
 * Imported directly by the composition root; do not add a barrel.
 */

import type { D1RelationsBuilder } from "../relations";

export const workItemRelations = (r: D1RelationsBuilder) => ({
	// =========================================================================
	// TEDI COGNITIVE & GOVERNANCE
	// =========================================================================

	tediApprovalRequests: {
		tedi: r.one.tedis({
			from: [r.tediApprovalRequests.orgId, r.tediApprovalRequests.tediId],
			to: [r.tedis.organizationId, r.tedis.id],
		}),
		organization: r.one.organizations({
			from: r.tediApprovalRequests.orgId,
			to: r.organizations.id,
		}),
	},

	tediRationaleRecords: {
		tedi: r.one.tedis({
			from: [r.tediRationaleRecords.orgId, r.tediRationaleRecords.tediId],
			to: [r.tedis.organizationId, r.tedis.id],
		}),
		organization: r.one.organizations({
			from: r.tediRationaleRecords.orgId,
			to: r.organizations.id,
		}),
	},

	tediGrowthSnapshots: {
		tedi: r.one.tedis({
			from: [r.tediGrowthSnapshots.orgId, r.tediGrowthSnapshots.tediId],
			to: [r.tedis.organizationId, r.tedis.id],
		}),
		organization: r.one.organizations({
			from: r.tediGrowthSnapshots.orgId,
			to: r.organizations.id,
		}),
	},

	tediObjectives: {
		tedi: r.one.tedis({
			from: [r.tediObjectives.orgId, r.tediObjectives.tediId],
			to: [r.tedis.organizationId, r.tedis.id],
		}),
		organization: r.one.organizations({
			from: r.tediObjectives.orgId,
			to: r.organizations.id,
		}),

		workItems: r.many.workItems(),
		projects: r.many.projects(),
	},

	projects: {
		organization: r.one.organizations({
			from: r.projects.orgId,
			to: r.organizations.id,
		}),
		leadTedi: r.one.tedis({
			from: [r.projects.orgId, r.projects.leadTediId],
			to: [r.tedis.organizationId, r.tedis.id],
			alias: "projectLead",
		}),
		objective: r.one.tediObjectives({
			from: [r.projects.orgId, r.projects.objectiveId],
			to: [r.tediObjectives.orgId, r.tediObjectives.id],
		}),
		workItems: r.many.workItems(),
	},

	workItems: {
		organization: r.one.organizations({
			from: r.workItems.orgId,
			to: r.organizations.id,
		}),
		// Self-referential hierarchy — ORM-level only; parentWorkItemId carries NO
		// db FK (a db self-FK would force a destructive work_items table recreate).
		parent: r.one.workItems({
			from: [r.workItems.orgId, r.workItems.parentWorkItemId],
			to: [r.workItems.orgId, r.workItems.id],
			alias: "workItemParent",
		}),
		children: r.many.workItems({ alias: "workItemParent" }),
		project: r.one.projects({
			from: [r.workItems.orgId, r.workItems.projectId],
			to: [r.projects.orgId, r.projects.id],
		}),
		objective: r.one.tediObjectives({
			from: [r.workItems.orgId, r.workItems.objectiveId],
			to: [r.tediObjectives.orgId, r.tediObjectives.id],
		}),
		comments: r.many.workItemComments(),
		outgoingRelations: r.many.workItemRelations({
			alias: "sourceWorkItemRelation",
		}),
		incomingRelations: r.many.workItemRelations({
			alias: "targetWorkItemRelation",
		}),
		attempts: r.many.workAttempts(),
		evidence: r.many.workEvidence(),
		events: r.many.workEvents(),
	},

	workItemComments: {
		organization: r.one.organizations({
			from: r.workItemComments.orgId,
			to: r.organizations.id,
		}),
		workItem: r.one.workItems({
			from: [r.workItemComments.orgId, r.workItemComments.workItemId],
			to: [r.workItems.orgId, r.workItems.id],
		}),
	},

	workItemRelations: {
		organization: r.one.organizations({
			from: r.workItemRelations.orgId,
			to: r.organizations.id,
		}),
		fromWorkItem: r.one.workItems({
			from: [r.workItemRelations.orgId, r.workItemRelations.fromWorkItemId],
			to: [r.workItems.orgId, r.workItems.id],
			alias: "sourceWorkItemRelation",
		}),
		toWorkItem: r.one.workItems({
			from: [r.workItemRelations.orgId, r.workItemRelations.toWorkItemId],
			to: [r.workItems.orgId, r.workItems.id],
			alias: "targetWorkItemRelation",
		}),
	},

	workAttempts: {
		organization: r.one.organizations({
			from: r.workAttempts.orgId,
			to: r.organizations.id,
		}),
		workItem: r.one.workItems({
			from: [r.workAttempts.orgId, r.workAttempts.workItemId],
			to: [r.workItems.orgId, r.workItems.id],
		}),
		executorSession: r.one.externalAgentSessions({
			from: [
				r.workAttempts.orgId,
				r.workAttempts.executorId,
				r.workAttempts.executorSessionId,
			],
			to: [
				r.externalAgentSessions.organizationId,
				r.externalAgentSessions.principalId,
				r.externalAgentSessions.id,
			],
		}),
	},

	workEvidence: {
		workItem: r.one.workItems({
			from: [r.workEvidence.orgId, r.workEvidence.workItemId],
			to: [r.workItems.orgId, r.workItems.id],
		}),
		attempt: r.one.workAttempts({
			from: [r.workEvidence.orgId, r.workEvidence.attemptId],
			to: [r.workAttempts.orgId, r.workAttempts.id],
		}),
	},

	workEvents: {
		workItem: r.one.workItems({
			from: [r.workEvents.orgId, r.workEvents.workItemId],
			to: [r.workItems.orgId, r.workItems.id],
		}),
		attempt: r.one.workAttempts({
			from: [r.workEvents.orgId, r.workEvents.attemptId],
			to: [r.workAttempts.orgId, r.workAttempts.id],
		}),
	},
});
