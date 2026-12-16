import { canonicalDigest } from "../../lib/blueprint-digest";
import { createError, ErrorCodes } from "../orpc";
import {
	TenantToolPolicySetSchema,
	TenantToolPolicyProfileDescriptorSchema,
	TenantToolPolicyMachineDescriptorSchema,
	TenantNativeRpcPolicyDescriptorSchema,
	TenantToolPolicyBoundDescriptorSchema,
	TenantToolPolicyRawMountDescriptorSchema,
	TenantToolPolicySchema,
} from "@tedix/api-contract/schemas/tenant-tool-policy";
import {
	consumeTenantToolPolicyPreparation,
	replaceTenantToolPolicy,
	findTenantToolPolicyRevisions,
	findTenantToolPolicySubjectFences,
	tenantPolicySubjectKey,
	findTenantToolPolicyCandidatesBySource,
	hasTenantToolPolicyFenceForSource,
	hasTenantToolPolicyFenceInOrganization,
	revokeTenantToolPolicy as revokeTenantToolPolicyQuery,
} from "@tedix/db/queries/tenant-tool-policy";
import { consumeMachineProviderProbeResult } from "@tedix/db/queries/provider-probe-receipts";
import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { getToolByIdForOrganization } from "@tedix/db/queries/tools";
import { requireOrgId } from "../org-scope";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { AUTHZ } from "../orpc-authorization";
import {
	assertGatewayOrganization,
	authOs,
	serviceOs,
} from "./mcp-governance-context";
import {
	machinePolicySubjectKeys,
	resolveTenantToolPolicyForGateway,
	uniqueSubjectMount,
} from "./tenant-policy-resolution";
import {
	currentProbeProfile,
	ownerReviewedAccountDigest,
	profileMount,
	probeReviewedProviderIdentity,
} from "./profile-mount-identity";
import { nativeRpcMount, resourceGenerationDigest } from "./native-rpc-mount";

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
