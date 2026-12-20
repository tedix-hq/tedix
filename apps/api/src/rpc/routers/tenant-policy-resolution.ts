import type * as z from "zod";
import { canonicalDigest } from "../../lib/blueprint-digest";
import {
	type ResolveTenantToolPolicyInput,
	type ResolveTenantToolPolicyResponseSchema,
	TenantToolPolicyBoundDescriptorSchema,
} from "@tedix/api-contract/schemas/tenant-tool-policy";
import {
	findTenantToolPolicyRevisions,
	findTenantToolPolicySubjectFences,
} from "@tedix/db/queries/tenant-tool-policy/policies";
import { tenantPolicySubjectKey } from "@tedix/db/queries/tenant-tool-policy/subject-key";
import { readGatewayAgentIdentityHeaders } from "../gateway-identity-headers";
import type { BaseContext } from "../orpc";
import { assertGatewayOrganization } from "./mcp-governance-context";
import {
	resolveSingleTenantToolPolicyForGateway,
	restrictivePolicyEffect,
} from "./tenant-policy-resolution-helpers";

export {
	machinePolicySubjectKeys,
	uniqueSubjectMount,
} from "./tenant-policy-resolution-helpers";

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
		if (other.kind !== descriptor.kind) return none;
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
