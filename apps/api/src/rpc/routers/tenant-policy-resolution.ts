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
import {
	findTenantToolPolicyRevisions,
	findTenantToolPolicySubjectFences,
	tenantPolicySubjectKey,
} from "@tedix/db/queries/tenant-tool-policy";
import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { getToolByIdForOrganization } from "@tedix/db/queries/tools";
import { isActiveOwnerOrAdmin } from "../org-membership";
import type { BaseContext } from "../orpc";
import { readGatewayAgentIdentityHeaders } from "../gateway-identity-headers";
import { assertGatewayOrganization } from "./mcp-governance-context";
import { currentProbeProfile } from "./profile-mount-identity";
import { resourceGenerationDigest } from "./native-rpc-mount";

function restrictivePolicyEffect(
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
async function resolveSingleTenantToolPolicyForGateway(
	context: BaseContext,
	input: ResolveTenantToolPolicyInput,
): Promise<z.infer<typeof ResolveTenantToolPolicyResponseSchema>> {
	await assertGatewayOrganization(context, input.organizationId);
	const none = { matched: false, revisionId: null, ruleDigest: null };
	const descriptor = input.descriptor;
	const isProfile = "kind" in descriptor;
	const mount = isProfile ? descriptor.mount : descriptor;
	if (
		mount.organizationId !== input.organizationId ||
		(await canonicalDigest(descriptor)) !== input.descriptorDigest
	)
		return none;
	if (isProfile && descriptor.kind !== "native_rpc") {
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
	if (isProfile && descriptor.kind === "native_rpc") {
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

/** Resolve every applicable subject together and bind the whole mount revision. */
export async function resolveTenantToolPolicyForGateway(
	context: BaseContext,
	input: ResolveTenantToolPolicyInput,
): Promise<z.infer<typeof ResolveTenantToolPolicyResponseSchema>> {
	// withServiceAuth does not copy these headers; withAuth does.
	readGatewayAgentIdentityHeaders(context);
	await assertGatewayOrganization(context, input.organizationId);
	const none = { matched: false, revisionId: null, ruleDigest: null };
	const descriptor = input.descriptor;
	const subjectKey = tenantPolicySubjectKey(descriptor);
	if (
		!subjectKey ||
		!("kind" in descriptor) ||
		(await canonicalDigest(descriptor)) !== input.descriptorDigest
	)
		return none;
	const mount = descriptor.mount;
	const scope = {
		organizationId: input.organizationId,
		rootAppId: mount.rootAppId,
		mountedToolId: mount.mountedToolId,
	};
	const fences = await findTenantToolPolicySubjectFences(context.db, scope);
	if (fences.some((item) => !item.subjectKey)) return none;
	let keys = [subjectKey];
	if (descriptor.kind === "machine" || descriptor.kind === "native_rpc") {
		const subject = descriptor.subject;
		if (!context.externalAgentSessionId || !context.externalAgentClientRecordId)
			return none;
		keys = [
			JSON.stringify([
				"machine-principal",
				subject.principalId,
				subject.mcpServerId,
			]),
			JSON.stringify([
				"machine-session",
				subject.principalId,
				subject.mcpServerId,
				context.externalAgentSessionId,
				context.externalAgentClientRecordId,
			]),
		];
	}
	const relevant = fences.filter(
		(item) => item.subjectKey && keys.includes(item.subjectKey),
	);
	if (
		!relevant.some((item) => item.subjectKey === subjectKey) ||
		relevant.some((item) => !item.policyRowId || item.revokedAt)
	)
		return none;
	const decisions = [];
	for (const fence of relevant) {
		const [row] = await findTenantToolPolicyRevisions(context.db, {
			...scope,
			subjectKey: fence.subjectKey!,
		});
		const parsed = TenantToolPolicyBoundDescriptorSchema.safeParse(
			row?.mountDescriptor,
		);
		if (
			!row ||
			!parsed.success ||
			!row.mountDigest ||
			row.id !== fence.policyId
		)
			return none;
		if (
			fence.subjectKey === subjectKey &&
			row.mountDigest !== input.descriptorDigest
		)
			return none;
		const other = parsed.data;
		if (!("kind" in other) || other.kind !== descriptor.kind) return none;
		if (
			descriptor.kind === "machine" &&
			(other.kind !== "machine" ||
				other.profileId !== descriptor.profileId ||
				other.profileDigest !== descriptor.profileDigest ||
				other.accountRevisionDigest !== descriptor.accountRevisionDigest)
		)
			return none;
		if ((await canonicalDigest(other.mount)) !== (await canonicalDigest(mount)))
			return none;
		const decision = await resolveSingleTenantToolPolicyForGateway(context, {
			...input,
			descriptor: other,
			descriptorDigest: row.mountDigest,
		});
		if (!decision.matched || !decision.ruleDigest || !decision.revisionId)
			return none;
		decisions.push(decision);
	}
	if (
		(await canonicalDigest(fences)) !==
		(await canonicalDigest(
			await findTenantToolPolicySubjectFences(context.db, scope),
		))
	)
		return none;
	const primary = decisions.find(
		(item) =>
			item.revisionId ===
			relevant.find((fence) => fence.subjectKey === subjectKey)?.policyId,
	);
	if (!primary) return none;
	const effects = decisions.flatMap((item) =>
		item.effect ? [item.effect] : [],
	);
	const merged = restrictivePolicyEffect(effects);
	if (effects.length > 0 && !merged) return none;
	const denied = merged?.disposition === "deny";
	const defaultAsk = !denied && decisions.some((item) => item.defaultAsk);
	if (
		defaultAsk &&
		effects.some((effect) => effect.riskTier === "external_side_effect")
	)
		return none;
	const ruleDigest = await canonicalDigest({
		fences,
		decisions: decisions.map((item) => ({
			revisionId: item.revisionId,
			ruleDigest: item.ruleDigest,
		})),
	});
	return {
		matched: true,
		revisionId: primary.revisionId,
		ruleDigest,
		...(defaultAsk
			? { defaultAsk: true as const }
			: { effect: merged ?? undefined }),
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
