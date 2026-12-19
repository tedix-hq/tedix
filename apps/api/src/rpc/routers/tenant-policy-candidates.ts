import {
	TenantNativeRpcPolicyDescriptorSchema,
	TenantToolPolicyMachineDescriptorSchema,
	TenantToolPolicyProfileDescriptorSchema,
} from "@tedix/api-contract/schemas/tenant-tool-policy";
import {
	findTenantToolPolicyCandidatesBySource,
	findTenantToolPolicyRevisions,
} from "@tedix/db/queries/tenant-tool-policy/policies";
import { assertGatewayOrganization, serviceOs } from "./mcp-governance-context";
import {
	machinePolicySubjectKeys,
	resolveTenantToolPolicyForGateway,
	uniqueSubjectMount,
} from "./tenant-policy-resolution";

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
