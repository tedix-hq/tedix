import { SESSION_ACTIVITY_RESOURCE } from "@tedix/api-contract/schemas/agent-session-requests";
import {
	OsDerivedAccessEnvelopeSchema,
	type OsDerivedAccessEnvelope,
	type OsDerivedResourceAccess,
} from "@tedix/api-contract/schemas/os-collaboration";
import { personalResourceScopesCover } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { getRunArtifact } from "@tedix/db/queries/artifact-reads";
import {
	getPersonalResourceDelegation,
	listActiveOwnerSkillPersonalResourceDelegations,
} from "@tedix/db/queries/personal-resource-delegations";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import type { PersonalResourceDelegationRow } from "@tedix/db/schema/personal-resource-delegations";
import type { BaseContext } from "../rpc/orpc";
import { hasConnectionCredentialResolutionAuthority } from "../rpc/orpc-authorization";
import { requireOrgId } from "../rpc/org-scope";
import { fetchNamedConnection } from "../rpc/routers/connections/connection-candidates";
import {
	declaredToolIds,
	deny,
	validateLivePersonalDelegation,
	validatePersonalDelegationToken,
} from "./personal-resource-delegation-authority";
import {
	personalDelegationSource,
	samePersonalSource,
} from "./personal-resource-delegation-source";

export type PersonalResourceDelegationUse = {
	delegationId: string;
	tediId: string;
	skillId: string;
	skillRevision: number;
	workspaceId: string;
	resourceId: string;
	providerId: string;
	connectionInstanceId: string;
	operation: string;
	toolId: string;
	providerResourceId: string;
	requiredScopes: string[];
};

// The engine can enter tenant code before the reconciler projects queued
// to running. The static dispatcher records this epoch fence before loading it.
async function runEpochStarted(
	context: BaseContext,
	organizationId: string,
	run: { id: string; status: string },
	epoch: number,
): Promise<boolean> {
	if (run.status === "running") return true;
	if (run.status !== "queued") return false;
	const started = await getRunArtifact(
		context.db,
		{ organizationId },
		run.id,
		`epochs/${epoch}/started.json`,
	);
	return started?.outcome === "success";
}

/** Before EACH credential lookup/provider operation. No cached consent decisions. */
export async function authorizePersonalResourceDelegation(
	context: BaseContext,
	input: PersonalResourceDelegationUse,
	now = new Date(),
): Promise<{
	delegation: PersonalResourceDelegationRow;
	ownerUserId: string;
	connectionInstanceId: string;
	approvedTokenIds: string[];
	skillRunId: string;
}> {
	const organizationId = requireOrgId(context);
	if (
		context.authType !== "service-binding" ||
		context.tediId !== input.tediId ||
		(input.providerId !== SESSION_ACTIVITY_RESOURCE.providerId &&
			!hasConnectionCredentialResolutionAuthority(context)) ||
		context.headers.get("X-Tedix-Mcp-Tool-Id") !== input.toolId
	)
		deny("Delegation requires a trusted worker tool execution");
	const runId = context.headers.get("X-Tedix-Skill-Run-Id");
	const epoch = context.headers.get("X-Tedix-Workflow-Execution-Epoch");
	if (
		!runId ||
		!epoch ||
		!/^\d+$/.test(epoch) ||
		!Number.isSafeInteger(Number(epoch))
	)
		deny("Delegation requires verified live run provenance");
	const run = await getSkillRun(
		context.db,
		runId,
		organizationId,
		context.env.ENVIRONMENT,
	);
	if (
		!run ||
		!(await runEpochStarted(context, organizationId, run, Number(epoch))) ||
		run.tediId !== input.tediId ||
		run.skillId !== input.skillId ||
		run.skillRevision !== input.skillRevision ||
		run.executionEpoch !== Number(epoch) ||
		run.workflowRetiredAt ||
		run.restartRequestedAt ||
		!run.workflowInstanceId ||
		!run.workflowSource ||
		!run.skillDoc ||
		!declaredToolIds(run.skillDoc).has(input.toolId)
	)
		deny(
			"The pinned workflow execution is not active or did not declare this tool",
		);
	const row = await getPersonalResourceDelegation(context.db, {
		organizationId,
		id: input.delegationId,
	});
	if (
		!row ||
		row.revokedAt ||
		Date.parse(row.expiresAt) <= now.getTime() ||
		!Number.isFinite(Date.parse(row.expiresAt)) ||
		row.tediId !== input.tediId ||
		row.skillId !== input.skillId ||
		row.workspaceId !== input.workspaceId ||
		row.resourceId !== input.resourceId ||
		row.providerId !== input.providerId ||
		row.connectionInstanceId !== input.connectionInstanceId ||
		row.providerResourceId !== input.providerResourceId ||
		!row.operations.includes(input.operation) ||
		!row.toolIds.includes(input.toolId) ||
		!personalResourceScopesCover(row.requiredScopes, input.requiredScopes)
	)
		deny("No current personal consent matches this exact operation");
	const approvedTokenIds = await validateLivePersonalDelegation(
		context,
		row,
		now,
	);
	const parsed = OsDerivedAccessEnvelopeSchema.safeParse(
		run.resourceAccessEnvelope,
	);
	const bound = parsed.success
		? parsed.data.sources.find(
				(source) =>
					source.connectionScope === "user" &&
					source.delegationId === row.id &&
					source.workspaceResourceId === row.resourceId,
			)
		: undefined;
	if (
		!bound ||
		!samePersonalSource(bound, row) ||
		!bound.operations.includes(input.operation) ||
		!bound.toolIds?.includes(input.toolId)
	)
		deny("The live run did not admit this exact personal resource operation");

	return {
		delegation: row,
		ownerUserId: row.ownerUserId,
		connectionInstanceId: row.connectionInstanceId,
		approvedTokenIds,
		skillRunId: run.id,
	};
}

/** Host-owned admission: validates every personal source before its immutable run snapshot is persisted. */
export async function validatePersonalRunSources(
	context: BaseContext,
	input: {
		tediId: string;
		skillId: string;
		resourceAccessEnvelope: OsDerivedAccessEnvelope;
	},
): Promise<OsDerivedAccessEnvelope> {
	const envelope = OsDerivedAccessEnvelopeSchema.parse(
		input.resourceAccessEnvelope,
	);
	const organizationId = requireOrgId(context);
	for (const source of envelope.sources) {
		if (source.connectionScope !== "user") continue;
		if (context.authType !== "user" && context.authType !== "service-binding")
			deny(
				"Personal run admission requires an owner or trusted internal service",
			);
		if (context.tediId && context.tediId !== input.tediId)
			deny("The acting worker does not match the admitted resource worker");
		const row = await getPersonalResourceDelegation(context.db, {
			organizationId,
			id: source.delegationId!,
		});
		if (
			!row ||
			row.tediId !== input.tediId ||
			row.skillId !== input.skillId ||
			!samePersonalSource(source, row) ||
			(context.authType === "user" && context.user?.sub !== row.ownerUserId)
		)
			deny("The admitted source does not match owner consent");
		await validateLivePersonalDelegation(context, row);
	}
	return envelope;
}
export async function resolvePersonalResourceDelegatedCredential(
	context: BaseContext,
	input: PersonalResourceDelegationUse,
) {
	const authority = await authorizePersonalResourceDelegation(context, input);
	const token = await fetchNamedConnection(
		context,
		{ userId: authority.ownerUserId, consent: "verified-owner-consent" },
		input.providerId,
		authority.connectionInstanceId,
		authority.delegation.requiredScopes,
	);
	if (
		!token?.accessToken ||
		(token.expiresAt && Number(token.expiresAt) <= Date.now() / 1000)
	)
		deny("The exact delegated credential is unavailable or expired");
	validatePersonalDelegationToken(
		authority.delegation,
		token,
		authority.approvedTokenIds,
		token.id,
	);
	await authorizePersonalResourceDelegation(context, input);
	return {
		accessToken: token.accessToken,
		delegation: authority.delegation,
		source: personalDelegationSource(authority.delegation),
	};
}
/**
 * Personal bytes remain private. The data owner always reads what was derived
 * from their data. A worker skill run reads it while the same owner still has
 * an active grant for that worker skill and resource. Nobody else reads it.
 */
export async function authorizePersonalDerivedSource(
	context: BaseContext,
	source: OsDerivedResourceAccess,
): Promise<boolean> {
	if (source.connectionScope !== "user" || !source.delegationId) return false;
	try {
		const row = await getPersonalResourceDelegation(context.db, {
			organizationId: requireOrgId(context),
			id: source.delegationId,
		});
		if (!row || !samePersonalSource(source, row)) return false;
		if (context.authType === "user")
			return context.user?.sub === row.ownerUserId && !context.tediId;
		if (context.authType !== "service-binding" || context.tediId !== row.tediId)
			return false;
		const runId = context.headers.get("X-Tedix-Skill-Run-Id"),
			epoch = context.headers.get("X-Tedix-Workflow-Execution-Epoch");
		if (!runId || !epoch || !/^\d+$/.test(epoch)) return false;
		const run = await getSkillRun(
			context.db,
			runId,
			row.organizationId,
			context.env.ENVIRONMENT,
		);
		if (
			!run ||
			!(await runEpochStarted(
				context,
				row.organizationId,
				run,
				Number(epoch),
			)) ||
			run.tediId !== row.tediId ||
			run.skillId !== row.skillId ||
			run.executionEpoch !== Number(epoch) ||
			run.workflowRetiredAt ||
			run.restartRequestedAt
		)
			return false;
		const now = new Date();
		const grants = await listActiveOwnerSkillPersonalResourceDelegations(
			context.db,
			{
				organizationId: row.organizationId,
				ownerUserId: row.ownerUserId,
				tediId: row.tediId,
				skillId: row.skillId,
				now: now.toISOString(),
			},
		);
		for (const grant of grants) {
			if (
				grant.workspaceId !== row.workspaceId ||
				grant.resourceId !== row.resourceId ||
				grant.providerId !== row.providerId ||
				grant.providerResourceId !== row.providerResourceId ||
				grant.connectionInstanceId !== row.connectionInstanceId ||
				!source.operations.every((operation) =>
					grant.operations.includes(operation),
				)
			)
				continue;
			try {
				await validateLivePersonalDelegation(context, grant, now);
				return true;
			} catch {
				// An inactive grant does not cover this source; try the next one.
			}
		}
		return false;
	} catch {
		return false;
	}
}
