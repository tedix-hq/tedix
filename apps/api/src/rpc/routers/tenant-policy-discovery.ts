import {
	TenantToolPolicyMachineDescriptorSchema,
	TenantToolPolicyProfileDescriptorSchema,
	TenantToolPolicySetSchema,
} from "@tedix/api-contract/schemas/tenant-tool-policy";
import {
	findTenantToolPolicyCandidatesBySource,
	findTenantToolPolicyRevisions,
} from "@tedix/db/queries/tenant-tool-policy/policies";
import { getToolByIdForOrganization } from "@tedix/db/queries/tools/app-tools";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { assertGatewayOrganization, serviceOs } from "./mcp-governance-context";
import { resourceGenerationDigest } from "./native-rpc-mount";
import { currentProbeProfile } from "./profile-mount-identity";
import {
	machinePolicySubjectKeys,
	resolveTenantToolPolicyForGateway,
	uniqueSubjectMount,
} from "./tenant-policy-resolution";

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
