import { toJsonValue } from "@tedix/db/utils/json";
import * as z from "zod";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { createError, ErrorCodes } from "../orpc";
import {
	type ResolveTenantToolPolicyInput,
	TenantToolPolicySetSchema,
	TenantToolPolicyEffectSchema,
	TenantToolPolicyBoundDescriptorSchema,
	TenantToolPolicyProfileDescriptorSchema,
	TenantToolPolicyMachineDescriptorSchema,
	TenantToolPolicyRawMountDescriptorSchema,
	TenantNativeRpcPolicyDescriptorSchema,
	TenantToolPolicySchema,
	ResolveTenantToolPolicyResponseSchema,
} from "@tedix/api-contract/schemas/tenant-tool-policy";
import {
	createTenantPolicyEvaluationBudget,
	evaluateTenantPolicyPredicate,
} from "@tedix/api-contract/utils/tenant-policy-predicate";
import {
	consumeTenantToolPolicyPreparation,
	replaceTenantToolPolicy,
	createTenantToolPolicyPreparation,
	findTenantToolPolicyRevisions,
	findTenantToolPolicySubjectFences,
	tenantPolicySubjectKey,
	findTenantToolPolicyCandidatesBySource,
	hasTenantToolPolicyFenceForSource,
	hasTenantToolPolicyFenceInOrganization,
	listTenantToolPolicies as listTenantToolPoliciesQuery,
	listDeletedTenantPolicyFences as listDeletedTenantPolicyFencesQuery,
	revokeTenantToolPolicy as revokeTenantToolPolicyQuery,
} from "@tedix/db/queries/tenant-tool-policy";
import {
	consumeProviderProbeResult,
	consumeMachineProviderProbeResult,
} from "@tedix/db/queries/provider-probe-receipts";
import {
	resolveAuthorizedExternalAgentMcpSession,
	listMachinePolicyInventoryCandidates,
} from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import { getToolByIdForOrganization } from "@tedix/db/queries/tools";
import { requireOrgId } from "../org-scope";
import { isActiveOwnerOrAdmin } from "../org-membership";
import type { BaseContext } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { readGatewayAgentIdentityHeaders } from "../orpc-forwarded-identity";
import {
	assertGatewayOrganization,
	authOs,
	hasVerifiedUserScope,
	serviceOs,
} from "./mcp-governance-context";
import {
	currentProbeProfile,
	resourceGenerationDigest,
	ownerReviewedAccountDigest,
	profileMount,
	nativeRpcMount,
	probeReviewedProviderIdentity,
} from "./mcp-governance-profile-mount";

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

async function machinePolicySubjectKeys(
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

function uniqueSubjectMount<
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

export const listDeletedTenantPolicyFences =
	authOs.listDeletedTenantPolicyFences
		.use(AUTHZ.settingsRead)
		.handler(async ({ context }) => ({
			items: await listDeletedTenantPolicyFencesQuery(
				context.db,
				requireOrgId(context),
			),
		}));

export const listTenantToolPolicies = authOs.listTenantToolPolicies
	.use(AUTHZ.settingsRead)
	.handler(async ({ context }) => {
		const rows = await listTenantToolPoliciesQuery(
			context.db,
			requireOrgId(context),
		);
		return { items: rows.map((row) => TenantToolPolicySchema.parse(row)) };
	});

export const prepareTenantToolPolicy = authOs.prepareTenantToolPolicy
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		if (
			context.authType !== "user" ||
			!context.userId ||
			!(await isActiveOwnerOrAdmin(context, organizationId, context.userId))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an organization owner or admin can prepare tool policies",
			);
		if (
			!(await getAppByIdForOrganization(
				context.db,
				input.rootAppId,
				organizationId,
			))
		)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"App not found in this organization",
			);
		const response = await context.env.MCP_SERVICE.fetch(
			new Request("https://mcp.internal/_internal/tenant-tool-policy/prepare", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Service-Binding": "true",
				},
				body: JSON.stringify({
					organizationId,
					rootAppId: input.rootAppId,
					mountedToolId: input.mountedToolId,
				}),
			}),
		);
		if (!response.ok)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The tool could not be prepared for policy review",
			);
		const result = (await response.json()) as {
			descriptor?: unknown;
			descriptorDigest?: unknown;
		};
		const parsed = TenantToolPolicyRawMountDescriptorSchema.safeParse(
			result.descriptor,
		);
		if (
			!parsed.success ||
			parsed.data.organizationId !== organizationId ||
			parsed.data.rootAppId !== input.rootAppId ||
			parsed.data.mountedToolId !== input.mountedToolId ||
			(await canonicalDigest(parsed.data)) !== result.descriptorDigest
		)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The prepared tool identity could not be verified",
			);
		const tool = await getToolByIdForOrganization(context.db, {
			organizationId,
			toolId: parsed.data.sourceToolRowId,
		});
		if (
			!tool ||
			!tool.enabled ||
			tool.appId !== parsed.data.sourceAppId ||
			tool.toolId !== parsed.data.sourceToolId
		)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Source tool not found in this organization",
			);
		const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
		const accountRevisionDigest = await ownerReviewedAccountDigest(
			context,
			parsed.data,
			input.exampleArgs,
		);
		const descriptor = { ...parsed.data, accountRevisionDigest };
		const descriptorDigest = await canonicalDigest(descriptor);
		const preparationId = crypto.randomUUID();
		await createTenantToolPolicyPreparation(context.db, {
			id: preparationId,
			organizationId,
			ownerId: context.userId,
			descriptor,
			descriptorDigest,
			sourceToolDigest: await canonicalDigest(tool),
			exampleArgsDigest: await canonicalDigest(input.exampleArgs),
			resourceGenerationDigest: await resourceGenerationDigest(
				context,
				descriptor,
			),
			expiresAt,
		});
		return {
			preparationId,
			descriptor,
			descriptorDigest,
			expiresAt,
		};
	});

export const prepareHybridTenantToolPolicy =
	authOs.prepareHybridTenantToolPolicy
		.use(AUTHZ.settingsWrite)
		.handler(async ({ input, context }) => {
			const organizationId = requireOrgId(context);
			const actor = context.userId;
			if (
				context.authType !== "user" ||
				!actor ||
				context.user?.sub !== actor ||
				!hasVerifiedUserScope(context, "connections.execute") ||
				!(await isActiveOwnerOrAdmin(context, organizationId, actor))
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"A verified owner connection grant is required",
				);
			const profile = await currentProbeProfile(
				context,
				organizationId,
				input.profileId,
			);
			if (
				!profile ||
				!(await isActiveOwnerOrAdmin(
					context,
					organizationId,
					profile.createdBy,
				))
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"The reviewed identity profile is unavailable",
				);
			const result = await consumeProviderProbeResult(context.db, {
				id: input.resultReceiptId,
				organizationId,
				actorUserId: actor,
				profileId: profile.id,
				profileDigest: profile.profileDigest,
				argsDigest: await canonicalDigest(input.exampleArgs),
				now: new Date().toISOString(),
			});
			if (!result)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Identity verification expired or was already used",
				);
			const fresh = await profileMount(
				context,
				organizationId,
				profile.mount.rootAppId,
				profile.mount.mountedToolId,
			);
			if (
				(await canonicalDigest(fresh)) !==
				(await canonicalDigest(profile.mount))
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"The tool changed since identity verification",
				);
			const tool = await getToolByIdForOrganization(context.db, {
				organizationId,
				toolId: fresh.sourceToolRowId,
			});
			if (
				!tool ||
				!tool.enabled ||
				tool.appId !== fresh.sourceAppId ||
				tool.toolId !== fresh.sourceToolId
			)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Source tool not found in this organization",
				);
			const descriptor = {
				kind: "profile" as const,
				mount: fresh,
				profileId: profile.id,
				profileDigest: profile.profileDigest,
				actorUserId: actor,
				accountRevisionDigest: result.accountRevisionDigest,
			};
			const descriptorDigest = await canonicalDigest(descriptor);
			const preparationId = crypto.randomUUID();
			const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
			await createTenantToolPolicyPreparation(context.db, {
				id: preparationId,
				organizationId,
				ownerId: actor,
				descriptor,
				descriptorDigest,
				sourceToolDigest: await canonicalDigest(tool),
				exampleArgsDigest: await canonicalDigest(input.exampleArgs),
				resourceGenerationDigest: await resourceGenerationDigest(
					context,
					fresh,
				),
				expiresAt,
			});
			return { preparationId, descriptor, descriptorDigest, expiresAt };
		});

export const prepareNativeRpcPolicy = authOs.prepareNativeRpcPolicy
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context),
			owner = context.userId;
		if (
			context.authType !== "user" ||
			!owner ||
			context.user?.sub !== owner ||
			!(await isActiveOwnerOrAdmin(context, organizationId, owner))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an active owner or admin can review a machine rule",
			);
		const active = await resolveAuthorizedExternalAgentMcpSession(context.db, {
			organizationId,
			principalId: input.principalId,
			sessionId: input.sessionId,
			clientRecordId: input.clientRecordId,
			now: new Date().toISOString(),
		});
		if (!active)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Machine session is no longer active",
			);
		const mount = await nativeRpcMount(
			context,
			organizationId,
			input.rootAppId,
			input.mountedToolId,
		);
		const tool = await getToolByIdForOrganization(context.db, {
			organizationId,
			toolId: mount.sourceToolRowId,
		});
		if (
			!tool ||
			!tool.enabled ||
			tool.appId !== mount.sourceAppId ||
			tool.toolId !== mount.sourceToolId
		)
			throw createError(ErrorCodes.NOT_FOUND, "Enabled source tool not found");
		const descriptor = {
			kind: "native_rpc" as const,
			mount,
			ownerUserId: owner,
			subject: {
				scope: "principal" as const,
				principalId: active.principal.id,
				mcpServerId: active.credential.mcpServerId,
			},
			reviewSessionId: input.sessionId,
			reviewClientRecordId: input.clientRecordId,
		};
		const descriptorDigest = await canonicalDigest(descriptor),
			preparationId = crypto.randomUUID(),
			expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
		await createTenantToolPolicyPreparation(context.db, {
			id: preparationId,
			organizationId,
			ownerId: owner,
			descriptor: toJsonValue(descriptor),
			descriptorDigest,
			sourceToolDigest: await canonicalDigest(tool),
			exampleArgsDigest: await canonicalDigest(input.exampleArgs),
			resourceGenerationDigest: await resourceGenerationDigest(context, mount),
			expiresAt,
		});
		return { preparationId, descriptor, descriptorDigest, expiresAt };
	});

export const prepareMachineTenantToolPolicy =
	authOs.prepareMachineTenantToolPolicy
		.use(AUTHZ.settingsWrite)
		.handler(async ({ input, context }) => {
			const organizationId = requireOrgId(context);
			const owner = context.userId;
			if (
				context.authType !== "user" ||
				!owner ||
				context.user?.sub !== owner ||
				!(await isActiveOwnerOrAdmin(context, organizationId, owner))
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only an active owner or admin can review a machine rule",
				);
			const profile = await currentProbeProfile(
				context,
				organizationId,
				input.profileId,
			);
			if (
				!profile ||
				!(await isActiveOwnerOrAdmin(
					context,
					organizationId,
					profile.createdBy,
				))
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"The reviewed identity profile is unavailable",
				);
			const result = await consumeMachineProviderProbeResult(context.db, {
				id: input.resultReceiptId,
				organizationId,
				profileId: profile.id,
				profileDigest: profile.profileDigest,
				argsDigest: await canonicalDigest(input.exampleArgs),
				now: new Date().toISOString(),
			});
			if (!result)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Machine verification expired or was already used",
				);
			const active = await resolveAuthorizedExternalAgentMcpSession(
				context.db,
				{
					organizationId,
					principalId: result.principalId,
					sessionId: result.sessionId,
					clientRecordId: result.clientRecordId,
					now: new Date().toISOString(),
				},
			);
			if (!active || active.credential.mcpServerId !== result.mcpServerId)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Machine session is no longer active",
				);
			const fresh = await profileMount(
				context,
				organizationId,
				profile.mount.rootAppId,
				profile.mount.mountedToolId,
			);
			if (
				(await canonicalDigest(fresh)) !==
				(await canonicalDigest(profile.mount))
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"The tool changed since machine verification",
				);
			const tool = await getToolByIdForOrganization(context.db, {
				organizationId,
				toolId: fresh.sourceToolRowId,
			});
			if (
				!tool ||
				!tool.enabled ||
				tool.appId !== fresh.sourceAppId ||
				tool.toolId !== fresh.sourceToolId
			)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Source tool not found in this organization",
				);
			const subject =
				input.subjectScope === "principal"
					? {
							scope: "principal" as const,
							principalId: result.principalId,
							mcpServerId: result.mcpServerId,
						}
					: {
							scope: "session" as const,
							principalId: result.principalId,
							sessionId: result.sessionId,
							clientRecordId: result.clientRecordId,
							clientId: result.clientId,
							mcpServerId: result.mcpServerId,
						};
			const descriptor = {
				kind: "machine" as const,
				mount: fresh,
				profileId: profile.id,
				profileDigest: profile.profileDigest,
				ownerUserId: owner,
				subject,
				credentialScope: "tenant" as const,
				accountRevisionDigest: result.accountRevisionDigest,
			};
			const descriptorDigest = await canonicalDigest(descriptor),
				preparationId = crypto.randomUUID(),
				expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
			await createTenantToolPolicyPreparation(context.db, {
				id: preparationId,
				organizationId,
				ownerId: owner,
				descriptor: toJsonValue(descriptor),
				descriptorDigest,
				sourceToolDigest: await canonicalDigest(tool),
				exampleArgsDigest: await canonicalDigest(input.exampleArgs),
				resourceGenerationDigest: await resourceGenerationDigest(
					context,
					fresh,
				),
				expiresAt,
			});
			return { preparationId, descriptor, descriptorDigest, expiresAt };
		});

export const createTenantToolPolicy = authOs.createTenantToolPolicy
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		if (
			context.authType !== "user" ||
			!context.userId ||
			!(await isActiveOwnerOrAdmin(context, organizationId, context.userId))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an organization owner or admin can change tool policies",
			);
		const preparation = await consumeTenantToolPolicyPreparation(context.db, {
			id: input.preparationId,
			organizationId,
			ownerId: context.userId,
			descriptorDigest: input.expectedDescriptorDigest,
			now: new Date().toISOString(),
		});
		if (!preparation)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Tool review expired or was already used; prepare it again",
			);
		if (
			!preparation.exampleArgsDigest ||
			(await canonicalDigest(input.exampleArgs)) !==
				preparation.exampleArgsDigest
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Example arguments changed; prepare the rule again",
			);
		const descriptor = TenantToolPolicyBoundDescriptorSchema.parse(
			preparation.descriptor,
		);
		if (!tenantPolicySubjectKey(descriptor))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Review a user or machine identity before saving this rule",
			);
		const isProfile = "kind" in descriptor;
		const mount = isProfile ? descriptor.mount : descriptor;
		if (
			mount.organizationId !== organizationId ||
			(await canonicalDigest(descriptor)) !== preparation.descriptorDigest
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Prepared tool identity is invalid",
			);
		const tool = await getToolByIdForOrganization(context.db, {
			organizationId,
			toolId: mount.sourceToolRowId,
		});
		if (!tool || tool.appId !== mount.sourceAppId || !tool.enabled)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Enabled tool not found in this organization",
			);
		const toolDigest = await canonicalDigest(tool);
		if (
			!preparation.sourceToolDigest ||
			toolDigest !== preparation.sourceToolDigest
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Tool changed since review; prepare it again",
			);
		if (isProfile && descriptor.kind === "native_rpc") {
			if (
				descriptor.ownerUserId !== context.userId ||
				(await canonicalDigest(
					await nativeRpcMount(
						context,
						organizationId,
						mount.rootAppId,
						mount.mountedToolId,
					),
				)) !== (await canonicalDigest(mount))
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Native tool changed since review; prepare it again",
				);
			const active = await resolveAuthorizedExternalAgentMcpSession(
				context.db,
				{
					organizationId,
					principalId: descriptor.subject.principalId,
					sessionId: descriptor.reviewSessionId,
					clientRecordId: descriptor.reviewClientRecordId,
					now: new Date().toISOString(),
				},
			);
			if (
				!active ||
				active.credential.mcpServerId !== descriptor.subject.mcpServerId
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Reviewed machine session is no longer active",
				);
		} else if (isProfile && descriptor.kind === "machine") {
			if (
				descriptor.ownerUserId !== context.userId ||
				!input.machineConfirmationReceiptId
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"A fresh machine confirmation and the reviewing owner are required",
				);
			const currentProfile = await currentProbeProfile(
				context,
				organizationId,
				descriptor.profileId,
			);
			if (
				!currentProfile ||
				currentProfile.profileDigest !== descriptor.profileDigest ||
				!(await isActiveOwnerOrAdmin(
					context,
					organizationId,
					currentProfile.createdBy,
				))
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"The reviewed identity profile is unavailable",
				);
			const confirmation = await consumeMachineProviderProbeResult(context.db, {
				id: input.machineConfirmationReceiptId,
				organizationId,
				profileId: descriptor.profileId,
				profileDigest: descriptor.profileDigest,
				argsDigest: await canonicalDigest(input.exampleArgs),
				now: new Date().toISOString(),
			});
			if (
				!confirmation ||
				confirmation.principalId !== descriptor.subject.principalId ||
				confirmation.mcpServerId !== descriptor.subject.mcpServerId ||
				confirmation.accountRevisionDigest !==
					descriptor.accountRevisionDigest ||
				(descriptor.subject.scope === "session" &&
					(confirmation.sessionId !== descriptor.subject.sessionId ||
						confirmation.clientRecordId !== descriptor.subject.clientRecordId ||
						confirmation.clientId !== descriptor.subject.clientId))
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Machine identity or account changed; verify it again",
				);
			const active = await resolveAuthorizedExternalAgentMcpSession(
				context.db,
				{
					organizationId,
					principalId: confirmation.principalId,
					sessionId: confirmation.sessionId,
					clientRecordId: confirmation.clientRecordId,
					now: new Date().toISOString(),
				},
			);
			if (!active || active.credential.mcpServerId !== confirmation.mcpServerId)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Machine session is no longer active",
				);
			const fresh = await profileMount(
				context,
				organizationId,
				mount.rootAppId,
				mount.mountedToolId,
			);
			if (
				(await canonicalDigest(fresh)) !== (await canonicalDigest(mount)) ||
				(await canonicalDigest(currentProfile.mount)) !==
					(await canonicalDigest(mount))
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Tool connection changed since review; prepare it again",
				);
		} else if (isProfile && descriptor.kind === "profile") {
			if (descriptor.actorUserId !== context.userId)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"The identity verification belongs to another requester",
				);
			const fresh = await profileMount(
				context,
				organizationId,
				mount.rootAppId,
				mount.mountedToolId,
			);
			if ((await canonicalDigest(fresh)) !== (await canonicalDigest(mount)))
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Tool connection changed since review; prepare it again",
				);
			const rechecked = await probeReviewedProviderIdentity(context, {
				organizationId,
				profileId: descriptor.profileId,
				exampleArgs: input.exampleArgs,
			});
			if (
				rechecked.profile.profileDigest !== descriptor.profileDigest ||
				rechecked.accountRevisionDigest !== descriptor.accountRevisionDigest
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Connection account changed since review; prepare it again",
				);
		} else {
			const freshResponse = await context.env.MCP_SERVICE.fetch(
				new Request(
					"https://mcp.internal/_internal/tenant-tool-policy/prepare",
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Service-Binding": "true",
						},
						body: JSON.stringify({
							organizationId,
							rootAppId: descriptor.rootAppId,
							mountedToolId: descriptor.mountedToolId,
						}),
					},
				),
			);
			if (!freshResponse.ok)
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Tool could not be rechecked; prepare it again",
				);
			const fresh = (await freshResponse.json()) as {
				descriptor?: unknown;
				descriptorDigest?: unknown;
			};
			const verified = TenantToolPolicyRawMountDescriptorSchema.safeParse(
				fresh.descriptor,
			);
			const { accountRevisionDigest, ...reviewedMount } = descriptor;
			if (
				!verified.success ||
				(await canonicalDigest(verified.data)) !==
					(await canonicalDigest(reviewedMount)) ||
				fresh.descriptorDigest !== (await canonicalDigest(reviewedMount))
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Tool connection changed since review; prepare it again",
				);
			if (
				(await ownerReviewedAccountDigest(
					context,
					verified.data,
					input.exampleArgs,
				)) !== accountRevisionDigest
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Connection account changed since review; prepare it again",
				);
		}
		const generations = await resourceGenerationDigest(context, mount);
		if (
			!preparation.resourceGenerationDigest ||
			generations !== preparation.resourceGenerationDigest
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Tool dependencies changed since review; prepare it again",
			);
		const ruleDigest = await canonicalDigest({
			organizationId,
			appId: tool.appId,
			rootAppId: mount.rootAppId,
			mountedToolId: mount.mountedToolId,
			toolRowId: tool.id,
			toolDigest,
			mountDigest: preparation.descriptorDigest,
			resourceGenerationDigest: generations,
			policySet: input.policySet,
		});
		const newRow = {
			id: crypto.randomUUID(),
			organizationId,
			appId: tool.appId,
			rootAppId: mount.rootAppId,
			mountedToolId: mount.mountedToolId,
			toolRowId: tool.id,
			toolDigest,
			mountDescriptor: descriptor,
			mountDigest: preparation.descriptorDigest,
			resourceGenerationDigest: generations,
			ruleDigest,
			predicate: input.policySet.rules[0]!.predicate,
			effect: input.policySet.rules[0]!.effect,
			policySet: input.policySet,
			createdBy: context.userId,
			createdAt: new Date().toISOString(),
		};
		const row = await replaceTenantToolPolicy(
			context.db,
			newRow,
			input.expectedRevisionId ?? null,
			input.regrantRevoked === true,
			input.recoverDeleted === true,
			input.recoverUnknownRevisionId ?? null,
			input.subjectRecoveryMode ?? null,
		);
		if (!row)
			throw createError(
				ErrorCodes.CONFLICT,
				"This rule changed or was revoked. Review the current revision before replacing it.",
			);
		return { policy: TenantToolPolicySchema.parse(row) };
	});

export const revokeTenantToolPolicy = authOs.revokeTenantToolPolicy
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		if (
			context.authType !== "user" ||
			!context.userId ||
			!(await isActiveOwnerOrAdmin(context, organizationId, context.userId))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an organization owner or admin can change tool policies",
			);
		const row = await revokeTenantToolPolicyQuery(
			context.db,
			{ organizationId, id: input.id },
			new Date().toISOString(),
		);
		if (!row)
			throw createError(ErrorCodes.NOT_FOUND, "Active tool policy not found");
		return { policy: TenantToolPolicySchema.parse(row) };
	});

export const resolveTenantToolPolicy =
	serviceOs.resolveTenantToolPolicy.handler(async ({ input, context }) =>
		resolveTenantToolPolicyForGateway(context, input),
	);

export const resolveTenantPolicyCandidate =
	serviceOs.resolveTenantPolicyCandidate.handler(async ({ input, context }) => {
		await assertGatewayOrganization(context, input.organizationId);
		const [row] = await findTenantToolPolicyRevisions(context.db, {
			organizationId: input.organizationId,
			rootAppId: input.rootAppId,
			mountedToolId: input.mountedToolId,
			subjectKey: JSON.stringify(["user", input.actorUserId]),
		});
		if (!row || row.revokedAt || !row.mountDigest) return { candidate: null };
		const parsed = TenantToolPolicyProfileDescriptorSchema.safeParse(
			row.mountDescriptor,
		);
		if (
			!parsed.success ||
			parsed.data.actorUserId !== input.actorUserId ||
			parsed.data.mount.rootAppId !== input.rootAppId ||
			parsed.data.mount.mountedToolId !== input.mountedToolId
		)
			return { candidate: null };
		const decision = await resolveTenantToolPolicyForGateway(context, {
			organizationId: input.organizationId,
			descriptor: parsed.data,
			descriptorDigest: row.mountDigest,
			args: input.args,
		});
		if (
			!decision.matched ||
			!decision.revisionId ||
			!decision.ruleDigest ||
			(!decision.effect && !decision.defaultAsk)
		)
			return { candidate: null };
		return {
			candidate: {
				descriptor: parsed.data,
				descriptorDigest: row.mountDigest,
				revisionId: decision.revisionId,
				ruleDigest: decision.ruleDigest,
				...(decision.effect
					? { effect: decision.effect }
					: { defaultAsk: true as const }),
			},
		};
	});

export const resolveTenantPolicySourceCandidate =
	serviceOs.resolveTenantPolicySourceCandidate.handler(
		async ({ input, context }) => {
			await assertGatewayOrganization(context, input.organizationId);
			const subjectKeys = [JSON.stringify(["user", input.actorUserId])];
			const rows = await findTenantToolPolicyCandidatesBySource(context.db, {
				...input,
				subjectKeys,
			});
			const row = uniqueSubjectMount(rows, subjectKeys);
			if (!row || row.revokedAt || !row.mountDigest) return { candidate: null };
			const parsed = TenantToolPolicyProfileDescriptorSchema.safeParse(
				row.mountDescriptor,
			);
			if (
				!parsed.success ||
				parsed.data.actorUserId !== input.actorUserId ||
				parsed.data.mount.rootAppId !== input.rootAppId ||
				parsed.data.mount.sourceAppId !== input.sourceAppId ||
				parsed.data.mount.sourceToolRowId !== input.sourceToolRowId
			)
				return { candidate: null };
			const decision = await resolveTenantToolPolicyForGateway(context, {
				organizationId: input.organizationId,
				descriptor: parsed.data,
				descriptorDigest: row.mountDigest,
				args: input.args,
			});
			if (
				!decision.matched ||
				!decision.revisionId ||
				!decision.ruleDigest ||
				(!decision.effect && !decision.defaultAsk)
			)
				return { candidate: null };
			return {
				candidate: {
					descriptor: parsed.data,
					descriptorDigest: row.mountDigest,
					revisionId: decision.revisionId,
					ruleDigest: decision.ruleDigest,
					...(decision.effect
						? { effect: decision.effect }
						: { defaultAsk: true as const }),
				},
			};
		},
	);

export const resolveTenantPolicyOrganizationPresence =
	serviceOs.resolveTenantPolicyOrganizationPresence.handler(
		async ({ input, context }) => {
			await assertGatewayOrganization(context, input.organizationId);
			return {
				fenced: await hasTenantToolPolicyFenceInOrganization(
					context.db,
					input.organizationId,
				),
			};
		},
	);

export const resolveTenantPolicyPresence =
	serviceOs.resolveTenantPolicyPresence.handler(async ({ input, context }) => {
		await assertGatewayOrganization(context, input.organizationId);
		return {
			fenced: await hasTenantToolPolicyFenceForSource(context.db, input),
		};
	});

export const resolveMachinePolicyAnyRoot =
	serviceOs.resolveMachinePolicyAnyRoot.handler(async ({ input, context }) => {
		await assertGatewayOrganization(context, input.organizationId);
		const subjectKeys = await machinePolicySubjectKeys(
			context,
			input.organizationId,
		);
		if (!subjectKeys.length) return { candidate: null };
		const rows = await findTenantToolPolicyCandidatesBySource(context.db, {
			...input,
			subjectKeys,
		});
		const row = uniqueSubjectMount(rows, subjectKeys);
		if (!row) return { candidate: null };
		const parsed = TenantToolPolicyMachineDescriptorSchema.safeParse(
			row.mountDescriptor,
		);
		if (
			!parsed.success ||
			!row.mountDigest ||
			row.revokedAt ||
			parsed.data.mount.sourceAppId !== input.sourceAppId ||
			parsed.data.mount.sourceToolRowId !== input.sourceToolRowId
		)
			return { candidate: null };
		const decision = await resolveTenantToolPolicyForGateway(context, {
			organizationId: input.organizationId,
			descriptor: parsed.data,
			descriptorDigest: row.mountDigest,
			args: input.args,
		});
		if (
			!decision.matched ||
			!decision.revisionId ||
			!decision.ruleDigest ||
			(!decision.effect && !decision.defaultAsk)
		)
			return { candidate: null };
		return {
			candidate: {
				descriptor: parsed.data,
				descriptorDigest: row.mountDigest,
				revisionId: decision.revisionId,
				ruleDigest: decision.ruleDigest,
				...(decision.effect
					? { effect: decision.effect }
					: { defaultAsk: true as const }),
			},
		};
	});

export const resolveNativeRpcPolicyCandidate =
	serviceOs.resolveNativeRpcPolicyCandidate.handler(
		async ({ input, context }) => {
			await assertGatewayOrganization(context, input.organizationId);
			const subjectKeys = await machinePolicySubjectKeys(
				context,
				input.organizationId,
			);
			if (!subjectKeys.length) return { candidate: null };
			const rows = await findTenantToolPolicyCandidatesBySource(context.db, {
				...input,
				subjectKeys,
			});
			const row = uniqueSubjectMount(rows, subjectKeys);
			if (!row) return { candidate: null };
			const parsed = TenantNativeRpcPolicyDescriptorSchema.safeParse(
				row.mountDescriptor,
			);
			if (
				!parsed.success ||
				!row.mountDigest ||
				row.revokedAt ||
				parsed.data.mount.rootAppId !== input.rootAppId ||
				parsed.data.mount.sourceAppId !== input.sourceAppId ||
				parsed.data.mount.sourceToolRowId !== input.sourceToolRowId
			)
				return { candidate: null };
			const decision = await resolveTenantToolPolicyForGateway(context, {
				organizationId: input.organizationId,
				descriptor: parsed.data,
				descriptorDigest: row.mountDigest,
				args: input.args,
			});
			if (
				!decision.matched ||
				!decision.revisionId ||
				!decision.ruleDigest ||
				(!decision.effect && !decision.defaultAsk)
			)
				return { candidate: null };
			return {
				candidate: {
					descriptor: parsed.data,
					descriptorDigest: row.mountDigest,
					revisionId: decision.revisionId,
					ruleDigest: decision.ruleDigest,
					...(decision.effect
						? { effect: decision.effect }
						: { defaultAsk: true as const }),
				},
			};
		},
	);

export const resolveMachinePolicyCandidate =
	serviceOs.resolveMachinePolicyCandidate.handler(
		async ({ input, context }) => {
			await assertGatewayOrganization(context, input.organizationId);
			const subjectKeys = await machinePolicySubjectKeys(
				context,
				input.organizationId,
			);
			if (!subjectKeys.length) return { candidate: null };
			const rows = await findTenantToolPolicyCandidatesBySource(context.db, {
				...input,
				subjectKeys,
			});
			const row = uniqueSubjectMount(rows, subjectKeys);
			if (!row) return { candidate: null };
			if (row.revokedAt || !row.mountDigest) return { candidate: null };
			const parsed = TenantToolPolicyMachineDescriptorSchema.safeParse(
				row.mountDescriptor,
			);
			if (
				!parsed.success ||
				parsed.data.mount.rootAppId !== input.rootAppId ||
				parsed.data.mount.sourceAppId !== input.sourceAppId ||
				parsed.data.mount.sourceToolRowId !== input.sourceToolRowId
			)
				return { candidate: null };
			const decision = await resolveTenantToolPolicyForGateway(context, {
				organizationId: input.organizationId,
				descriptor: parsed.data,
				descriptorDigest: row.mountDigest,
				args: input.args,
			});
			if (
				!decision.matched ||
				!decision.revisionId ||
				!decision.ruleDigest ||
				(!decision.effect && !decision.defaultAsk)
			)
				return { candidate: null };
			return {
				candidate: {
					descriptor: parsed.data,
					descriptorDigest: row.mountDigest,
					revisionId: decision.revisionId,
					ruleDigest: decision.ruleDigest,
					...(decision.effect
						? { effect: decision.effect }
						: { defaultAsk: true as const }),
				},
			};
		},
	);

export const resolveMachinePolicyDiscovery =
	serviceOs.resolveMachinePolicyDiscovery.handler(
		async ({ input, context }) => {
			await assertGatewayOrganization(context, input.organizationId);
			const subjectKeys = await machinePolicySubjectKeys(
				context,
				input.organizationId,
			);
			if (!subjectKeys.length) return { potential: false };
			const rows = await findTenantToolPolicyCandidatesBySource(context.db, {
				...input,
				subjectKeys,
			});
			const row = uniqueSubjectMount(rows, subjectKeys);
			if (!row) return { potential: false };
			const descriptor = TenantToolPolicyMachineDescriptorSchema.safeParse(
				row.mountDescriptor,
			);
			const set = TenantToolPolicySetSchema.safeParse(row.policySet);
			if (
				!descriptor.success ||
				!set.success ||
				!row.mountDigest ||
				row.revokedAt ||
				descriptor.data.mount.rootAppId !== input.rootAppId ||
				descriptor.data.mount.sourceAppId !== input.sourceAppId ||
				descriptor.data.mount.sourceToolRowId !== input.sourceToolRowId
			)
				return { potential: false };
			const decision = await resolveTenantToolPolicyForGateway(context, {
				organizationId: input.organizationId,
				descriptor: descriptor.data,
				descriptorDigest: row.mountDigest,
				args: {},
			});
			return {
				potential:
					decision.matched &&
					set.data.rules.some(
						({ effect }) =>
							effect.disposition !== "deny" &&
							effect.riskTier === "bounded_write" &&
							effect.blastRadius === "single_resource",
					),
			};
		},
	);

export const resolveTenantPolicyDiscovery =
	serviceOs.resolveTenantPolicyDiscovery.handler(async ({ input, context }) => {
		await assertGatewayOrganization(context, input.organizationId);
		const fences = await findTenantToolPolicySubjectFences(context.db, {
			organizationId: input.organizationId,
			rootAppId: input.rootAppId,
			mountedToolId: input.mountedToolId,
		});
		if (fences.some((fence) => !fence.subjectKey)) return { potential: false };
		const [row] = await findTenantToolPolicyRevisions(context.db, {
			organizationId: input.organizationId,
			rootAppId: input.rootAppId,
			mountedToolId: input.mountedToolId,
			subjectKey: JSON.stringify(["user", input.actorUserId]),
		});
		if (
			!row ||
			row.revokedAt ||
			!row.mountDigest ||
			!row.resourceGenerationDigest
		)
			return { potential: false };
		const parsed = TenantToolPolicyProfileDescriptorSchema.safeParse(
			row.mountDescriptor,
		);
		const set = TenantToolPolicySetSchema.safeParse(row.policySet);
		if (
			!parsed.success ||
			!set.success ||
			parsed.data.actorUserId !== input.actorUserId ||
			parsed.data.mount.organizationId !== input.organizationId ||
			parsed.data.mount.rootAppId !== input.rootAppId ||
			parsed.data.mount.mountedToolId !== input.mountedToolId ||
			(await canonicalDigest(parsed.data)) !== row.mountDigest
		)
			return { potential: false };
		const profile = await currentProbeProfile(
			context,
			input.organizationId,
			parsed.data.profileId,
		);
		if (
			!profile ||
			profile.profileDigest !== parsed.data.profileDigest ||
			(await canonicalDigest(profile.mount)) !==
				(await canonicalDigest(parsed.data.mount)) ||
			!(await isActiveOwnerOrAdmin(
				context,
				input.organizationId,
				input.actorUserId,
			)) ||
			!(await isActiveOwnerOrAdmin(
				context,
				input.organizationId,
				profile.createdBy,
			))
		)
			return { potential: false };
		const tool = await getToolByIdForOrganization(context.db, {
			organizationId: input.organizationId,
			toolId: parsed.data.mount.sourceToolRowId,
		});
		if (
			!tool ||
			!tool.enabled ||
			row.toolRowId !== tool.id ||
			row.appId !== tool.appId ||
			tool.appId !== parsed.data.mount.sourceAppId ||
			(await canonicalDigest(tool)) !== row.toolDigest ||
			(await resourceGenerationDigest(context, parsed.data.mount)) !==
				row.resourceGenerationDigest
		)
			return { potential: false };
		const digest = await canonicalDigest({
			organizationId: row.organizationId,
			appId: row.appId,
			rootAppId: row.rootAppId,
			mountedToolId: row.mountedToolId,
			toolRowId: row.toolRowId,
			toolDigest: row.toolDigest,
			mountDigest: row.mountDigest,
			resourceGenerationDigest: row.resourceGenerationDigest,
			policySet: row.policySet,
		});
		if (digest !== row.ruleDigest) return { potential: false };
		return {
			potential: set.data.rules.some(
				({ effect }) =>
					effect.disposition !== "deny" &&
					effect.riskTier === "bounded_write" &&
					effect.blastRadius === "single_resource",
			),
		};
	});

export const listMachinePolicyInventory = authOs.listMachinePolicyInventory
	.use(AUTHZ.settingsWrite)
	.handler(async ({ context }) => {
		const organizationId = requireOrgId(context);
		if (
			context.authType !== "user" ||
			!context.userId ||
			context.user?.sub !== context.userId ||
			!(await isActiveOwnerOrAdmin(context, organizationId, context.userId))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an active owner or admin can review machine sessions",
			);
		const now = new Date().toISOString();
		const candidates = await listMachinePolicyInventoryCandidates(context.db, {
			organizationId,
			now,
		});
		const checked = await Promise.all(
			candidates.map(async (candidate) =>
				resolveAuthorizedExternalAgentMcpSession(context.db, {
					organizationId,
					...candidate,
					now,
				}),
			),
		);
		return {
			items: checked.flatMap((entry) =>
				entry
					? [
							{
								principalId: entry.principal.id,
								principalName:
									entry.principal.displayName || entry.principal.id,
								sessionId: entry.session.id,
								clientRecordId: entry.credential.clientRecordId,
								mcpServerId: entry.credential.mcpServerId,
							},
						]
					: [],
			),
		};
	});
