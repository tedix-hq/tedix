import * as z from "zod";
import { canonicalDigest } from "../../lib/blueprint-digest";
import {
	type ResolveTenantToolPolicyInput,
	TenantToolPolicySetSchema,
	TenantToolPolicyEffectSchema,
	TenantToolPolicyBoundDescriptorSchema,
	ResolveTenantToolPolicyResponseSchema,
} from "@tedix/api-contract/schemas/tenant-tool-policy";
import {
	createTenantPolicyEvaluationBudget,
	evaluateTenantPolicyPredicate,
} from "@tedix/api-contract/utils/tenant-policy-predicate";
import { findTenantToolPolicyRevisions } from "@tedix/db/queries/tenant-tool-policy/policies";
import { tenantPolicySubjectKey } from "@tedix/db/queries/tenant-tool-policy/subject-key";
import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { getToolByIdForOrganization } from "@tedix/db/queries/tools/app-tools";
import { isActiveOwnerOrAdmin } from "../org-membership";
import type { BaseContext } from "../orpc";
import { readGatewayAgentIdentityHeaders } from "../gateway-identity-headers";
import { assertGatewayOrganization } from "./mcp-governance-context";
import { currentProbeProfile } from "./profile-mount-identity";
import { resourceGenerationDigest } from "./native-rpc-mount";

export function restrictivePolicyEffect(
	effects: Array<z.infer<typeof TenantToolPolicyEffectSchema>>,
) {
	if (!effects.length) return null;
	const disposition = effects.some((effect) => effect.disposition === "deny")
		? "deny"
		: effects.some((effect) => effect.disposition === "ask")
			? "ask"
			: "allow";
	const riskOrder = [
		"read",
		"bounded_write",
		"high_impact_write",
		"external_side_effect",
	] as const;
	const radiusOrder = [
		"none",
		"single_resource",
		"tenant",
		"multi_tenant",
		"external_system",
	] as const;
	const riskTier =
		riskOrder[
			Math.max(...effects.map((effect) => riskOrder.indexOf(effect.riskTier)))
		];
	const blastRadius =
		radiusOrder[
			Math.max(
				...effects.map((effect) => radiusOrder.indexOf(effect.blastRadius)),
			)
		];
	const merged = TenantToolPolicyEffectSchema.safeParse({
		disposition,
		riskTier,
		blastRadius,
	});
	return merged.success ? merged.data : null;
}

/** Resolve the latest owner-reviewed mount revision; callers recheck before execution. */
export async function resolveSingleTenantToolPolicyForGateway(
	context: BaseContext,
	input: ResolveTenantToolPolicyInput,
): Promise<z.infer<typeof ResolveTenantToolPolicyResponseSchema>> {
	await assertGatewayOrganization(context, input.organizationId);
	const none = { matched: false, revisionId: null, ruleDigest: null };
	const descriptor = input.descriptor;
	const mount = descriptor.mount;
	if (
		mount.organizationId !== input.organizationId ||
		(await canonicalDigest(descriptor)) !== input.descriptorDigest
	)
		return none;
	if (descriptor.kind !== "native_rpc") {
		const profile = await currentProbeProfile(
			context,
			input.organizationId,
			descriptor.profileId,
		);
		if (
			!profile ||
			profile.profileDigest !== descriptor.profileDigest ||
			(await canonicalDigest(profile.mount)) !==
				(await canonicalDigest(mount)) ||
			!(await isActiveOwnerOrAdmin(
				context,
				input.organizationId,
				profile.createdBy,
			))
		)
			return none;
		if (descriptor.kind === "profile") {
			if (
				!(await isActiveOwnerOrAdmin(
					context,
					input.organizationId,
					descriptor.actorUserId,
				))
			)
				return none;
		} else {
			const subject = descriptor.subject;
			const sessionId = context.externalAgentSessionId,
				clientRecordId = context.externalAgentClientRecordId;
			if (
				context.authType !== "service-binding" ||
				context.externalAgentPrincipalId !== subject.principalId ||
				!sessionId ||
				!clientRecordId ||
				(subject.scope === "session" &&
					(sessionId !== subject.sessionId ||
						clientRecordId !== subject.clientRecordId)) ||
				!context.tediScopes?.includes("connections.execute") ||
				!(await isActiveOwnerOrAdmin(
					context,
					input.organizationId,
					descriptor.ownerUserId,
				))
			)
				return none;
			const active = await resolveAuthorizedExternalAgentMcpSession(
				context.db,
				{
					organizationId: input.organizationId,
					principalId: subject.principalId,
					sessionId,
					clientRecordId,
					now: new Date().toISOString(),
				},
			);
			if (!active || active.credential.mcpServerId !== subject.mcpServerId)
				return none;
		}
	}
	if (descriptor.kind === "native_rpc") {
		const subject = descriptor.subject;
		const sessionId = context.externalAgentSessionId,
			clientRecordId = context.externalAgentClientRecordId;
		if (
			context.authType !== "service-binding" ||
			context.externalAgentPrincipalId !== subject.principalId ||
			!sessionId ||
			!clientRecordId ||
			(subject.scope === "session" &&
				(sessionId !== subject.sessionId ||
					clientRecordId !== subject.clientRecordId)) ||
			!(await isActiveOwnerOrAdmin(
				context,
				input.organizationId,
				descriptor.ownerUserId,
			))
		)
			return none;
		const active = await resolveAuthorizedExternalAgentMcpSession(context.db, {
			organizationId: input.organizationId,
			principalId: subject.principalId,
			sessionId,
			clientRecordId,
			now: new Date().toISOString(),
		});
		if (!active || active.credential.mcpServerId !== subject.mcpServerId)
			return none;
	}
	const tool = await getToolByIdForOrganization(context.db, {
		organizationId: input.organizationId,
		toolId: mount.sourceToolRowId,
	});
	if (!tool || !tool.enabled || tool.appId !== mount.sourceAppId) return none;
	const toolDigest = await canonicalDigest(tool);
	const subjectKey = tenantPolicySubjectKey(descriptor);
	if (!subjectKey) return none;
	const revisions = await findTenantToolPolicyRevisions(context.db, {
		organizationId: input.organizationId,
		rootAppId: mount.rootAppId,
		mountedToolId: mount.mountedToolId,
		subjectKey,
	});
	const row = revisions[0];
	if (!row) return none;
	const generations = await resourceGenerationDigest(context, mount);
	const saved = TenantToolPolicyBoundDescriptorSchema.safeParse(
		row.mountDescriptor,
	);
	if (
		!saved.success ||
		(await canonicalDigest(saved.data)) !== input.descriptorDigest ||
		row.revokedAt ||
		row.appId !== tool.appId ||
		row.toolRowId !== tool.id ||
		row.toolDigest !== toolDigest ||
		!row.resourceGenerationDigest ||
		row.resourceGenerationDigest !== generations ||
		row.mountDigest !== input.descriptorDigest
	)
		return none;
	const policySet = TenantToolPolicySetSchema.safeParse(row.policySet);
	if (!policySet.success) return none;
	const matching: typeof policySet.data.rules = [];
	const budget = createTenantPolicyEvaluationBudget();
	let evaluationInvalid = false;
	for (const rule of policySet.data.rules) {
		const result = evaluateTenantPolicyPredicate(
			rule.predicate,
			input.args,
			budget,
		);
		if (result === "invalid") {
			evaluationInvalid = true;
			break;
		}
		if (result === "match") matching.push(rule);
	}
	const selected = restrictivePolicyEffect(matching.map((rule) => rule.effect));
	const ruleDigest = await canonicalDigest({
		organizationId: row.organizationId,
		appId: row.appId,
		rootAppId: row.rootAppId,
		mountedToolId: row.mountedToolId,
		toolRowId: row.toolRowId,
		toolDigest,
		mountDigest: row.mountDigest,
		resourceGenerationDigest: row.resourceGenerationDigest,
		policySet: row.policySet,
	});
	if (ruleDigest !== row.ruleDigest) return none;
	if (!evaluationInvalid && matching.length > 0 && !selected) return none;
	if (evaluationInvalid || !selected)
		return {
			matched: true,
			revisionId: row.id,
			ruleDigest,
			defaultAsk: true as const,
		};
	return {
		matched: true,
		revisionId: row.id,
		ruleDigest,
		effect: selected,
	};
}

export async function machinePolicySubjectKeys(
	context: BaseContext,
	organizationId: string,
) {
	// withServiceAuth does not copy these headers; withAuth does.
	readGatewayAgentIdentityHeaders(context);
	const principalId = context.externalAgentPrincipalId,
		sessionId = context.externalAgentSessionId,
		clientRecordId = context.externalAgentClientRecordId;
	if (
		context.authType !== "service-binding" ||
		!principalId ||
		!sessionId ||
		!clientRecordId
	)
		return [];
	const active = await resolveAuthorizedExternalAgentMcpSession(context.db, {
		organizationId,
		principalId,
		sessionId,
		clientRecordId,
		now: new Date().toISOString(),
	});
	if (!active?.credential.mcpServerId) return [];
	return [
		JSON.stringify([
			"machine-session",
			principalId,
			active.credential.mcpServerId,
			sessionId,
			clientRecordId,
		]),
		JSON.stringify([
			"machine-principal",
			principalId,
			active.credential.mcpServerId,
		]),
	];
}

export function uniqueSubjectMount<
	T extends {
		rootAppId: string | null;
		mountedToolId: string | null;
		mountDescriptor: unknown;
	},
>(rows: T[], subjectKeys: string[]): T | undefined {
	if (
		new Set(
			rows.map((row) => JSON.stringify([row.rootAppId, row.mountedToolId])),
		).size !== 1
	)
		return undefined;
	return subjectKeys
		.map((key) =>
			rows.find((row) => tenantPolicySubjectKey(row.mountDescriptor) === key),
		)
		.find(Boolean);
}
