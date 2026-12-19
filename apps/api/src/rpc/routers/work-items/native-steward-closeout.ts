import { createRouterClient } from "@orpc/server";
import { KernelRequestPolicySchema } from "@tedix/api-contract/schemas/kernel-request";
import type { NativeStewardCloseoutProof } from "@tedix/api-contract/schemas/steward-closeout";
import {
	WorkAttemptSettlementSchema,
	workSettlementCommits,
} from "@tedix/api-contract/schemas/work-attempts";
import { decideAutonomousAction } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { closeoutRequiresHuman } from "@tedix/api-contract/utils/delegated-work-closeout";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { getPolicyPackById } from "@tedix/db/queries/control-plane/definitions";
import { canonicalCommit } from "@tedix/db/queries/git-commit-aliases";
import { getActiveOrganizationPolicyPack } from "@tedix/db/queries/kernel-runtime-support";
import { findRepositoryPushObservations } from "@tedix/db/queries/repository-push-observations";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { readDelegationAutonomyLessons } from "@tedix/db/queries/work-items/delegation-autonomy";
import type { NativeStewardCloseoutFence } from "@tedix/db/queries/work-items/work-item-complete";
import { guardedFetch } from "@tedix/ssrf-guard";
import { readConfiguredRepositoryDelivery } from "../../../kernel/request-target-readers";
import { boundedText } from "../../../lib/bounded-text";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { assertNativeStewardCloseout } from "./native-steward-closeout-validation";

const forbidden = (message: string): never => {
	throw createError(ErrorCodes.FORBIDDEN, message);
};

export async function prepareNativeStewardCloseout(
	context: BaseContext,
	input: { id: string; nativeStewardCloseout: NativeStewardCloseoutProof },
) {
	const scope = await assertNativeStewardCloseout(context, input);
	if (scope.completed) return { ...scope, fence: null, closingComment: null };
	const latest = (
		await listWorkItemAttempts(context.db, {
			orgId: scope.item.orgId,
			workItemId: scope.item.id,
			limit: 1,
		})
	).data[0];
	const storedSourceCommit = workSettlementCommits(
		WorkAttemptSettlementSchema.safeParse(latest?.metadata.settlement).data,
	)[0];
	const sourceCommit = storedSourceCommit
		? await canonicalCommit(context.db, storedSourceCommit)
		: undefined;
	if (
		!latest ||
		latest.runtimeState !== "finished" ||
		latest.outcome !== "succeeded" ||
		!latest.finishedAt ||
		typeof sourceCommit !== "string" ||
		!/^[a-f\d]{40}$/.test(sourceCommit)
	)
		return forbidden(
			"Steward closeout requires the latest settled successful Attempt with an exact typed source commit",
		);
	if (!Number.isFinite(Date.parse(scope.item.createdAt)))
		return forbidden("The source Work creation timestamp is unavailable");
	const { mcpGovernanceContractRouter } = await import("../mcp-governance");
	const assertCurrentTransport = async () => {
		const transport = await createRouterClient(mcpGovernanceContractRouter, {
			context,
		}).resolveAgentTransportPolicy({
			organizationId: scope.item.orgId,
			tediId: context.tediId!,
		});
		// Only disposition and its receipt change; the target's implementation risk remains unchanged.
		const autonomy = decideAutonomousAction({
			policy: transport.autonomy,
			risk: "medium",
			content:
				"Complete the explicitly requested Work record after source and delivery verification",
			classId: "native:complete_steward_work",
		});
		if (
			transport.requireExplicitApprovalPolicy ||
			transport.platformAutonomy === false ||
			closeoutRequiresHuman(transport.autonomy?.askForClasses) ||
			!autonomy.autoApprove
		)
			return forbidden(
				"Current policy does not authorize autonomous steward completion",
			);
	};
	await assertCurrentTransport();
	const pack = await getActiveOrganizationPolicyPack(
		context.db,
		scope.item.orgId,
	);
	const policy = KernelRequestPolicySchema.safeParse(
		pack?.definition.kernelRequestCoordinator,
	);
	const configured = policy.success
		? policy.data.repositoryTargets.find(
				(row) => row.id === scope.target.repositoryTargetId,
			)
		: null;
	if (
		!policy.success ||
		!configured ||
		!pack ||
		!policy.data.enabled ||
		policy.data.workAttemptDelivery?.observerProjectId !== scope.item.projectId
	)
		return forbidden(
			"A matching registered repository delivery target is unavailable",
		);
	const response = await guardedFetch(
		configured.liveManifestUrl,
		{ signal: AbortSignal.timeout(policy.data.probeTimeoutMs) },
		{ allowTedixHosts: true, maxRedirects: 0 },
	);
	if (!response.ok) forbidden("The configured live manifest is unavailable");
	let manifest: Record<string, unknown> | null;
	try {
		manifest = asRecord(JSON.parse(await boundedText(response)));
	} catch {
		return forbidden("The configured live manifest identity is invalid");
	}
	if (
		manifest?.repository !== configured.repository ||
		manifest.surface !== configured.surface ||
		typeof manifest.commitSha !== "string" ||
		!/^[a-f\d]{40}$/.test(manifest.commitSha)
	)
		return forbidden("The configured live manifest identity is invalid");
	const liveCommitSha = await canonicalCommit(
		context.db,
		manifest.commitSha as string,
	);
	const delivered = await readConfiguredRepositoryDelivery(
		context,
		scope.item.orgId,
		policy.data,
		{
			kind: "repository_delivery",
			targetId: configured.id,
			surface: configured.surface,
			commitSha: liveCommitSha,
			sourceCommit: sourceCommit as string,
		},
	);
	if (
		delivered.liveSha !== liveCommitSha ||
		delivered.shipSha !== liveCommitSha ||
		delivered.shipStatus !== "success" ||
		delivered.surface !== configured.surface
	)
		return forbidden("Managed delivery changed or remains unverified");
	if (
		delivered.sourceAncestry?.sourceCommit !== sourceCommit ||
		delivered.sourceAncestry.liveCommitSha !== liveCommitSha ||
		delivered.sourceAncestry.mainCommitSha !== delivered.mainSha
	)
		return forbidden(
			"Source ancestry through the live surface to current main is unverified",
		);
	const observations = await findRepositoryPushObservations(context.db, {
		orgId: scope.item.orgId,
		projectId: scope.item.projectId!,
		shas: [sourceCommit as string],
		since: new Date(
			Date.parse(scope.item.createdAt) - 24 * 3600_000,
		).toISOString(),
	});
	const observed = observations.find(
		(row) =>
			row.sha === sourceCommit ||
			row.commitShas.includes(sourceCommit as string),
	);
	if (!observed)
		return forbidden("A registered source push observation is unavailable");
	const evidenceRefs = [
		...delivered.evidenceRefs,
		`repository-observation:${observed.id}`,
	];
	const fresh = await assertNativeStewardCloseout(context, input);
	if (fresh.completed) return { ...fresh, fence: null, closingComment: null };
	const autonomyLessonClasses = [
		...new Set(
			await readDelegationAutonomyLessons(context.db, scope.item.orgId),
		),
	].sort();
	const tediPolicyPackId = fresh.tedi.policyPackId ?? null;
	const tediPolicyPack = tediPolicyPackId
		? await getPolicyPackById(context.db, tediPolicyPackId)
		: null;
	if (
		tediPolicyPackId &&
		(!tediPolicyPack ||
			tediPolicyPack.status !== "active" ||
			(tediPolicyPack.organizationId !== null &&
				tediPolicyPack.organizationId !== scope.item.orgId))
	)
		return forbidden("The steward's linked policy is unavailable or revoked");
	await assertCurrentTransport();
	const fence: NativeStewardCloseoutFence = {
		homeRunId: scope.proof.homeRunId,
		runId: scope.proof.runId,
		linkedWorkItemId: scope.proof.linkedWorkItemId,
		coordinatorAttemptId: fresh.coordinator.id,
		coordinatorAdmissionId: fresh.coordinator.admissionId!,
		ownerUserId: scope.owner.descopeUserId,
		tediId: context.tediId!,
		targetWorkItemVersion: scope.proof.expectedWorkItemVersion,
		sourceAttemptId: latest!.id,
		sourceAttemptMetadata: latest!.metadata ?? {},
		sourceCommit: storedSourceCommit as string,
		repositoryTargetId: scope.target.repositoryTargetId,
		policyPackId: pack.id,
		policyDefinition: JSON.stringify(pack.definition),
		capabilityPlanJson: fresh.capabilityPlanJson,
		tediPolicyPackId,
		tediPolicyDefinition: tediPolicyPack
			? JSON.stringify(tediPolicyPack.definition)
			: null,
		autonomyLessonClasses,
	};
	return {
		...fresh,
		fence,
		closingComment: {
			id: scope.commentId,
			body: `Completed after native steward verification: ${sourceCommit}; ${configured.surface} is live on ${liveCommitSha}.`,
			metadata: {
				source: "native-steward-closeout.v1",
				homeRunId: scope.proof.homeRunId,
				childRunId: scope.proof.runId,
				linkedWorkItemId: scope.proof.linkedWorkItemId,
				targetWorkItemVersion: scope.proof.expectedWorkItemVersion,
				sourceAttemptId: latest!.id,
				sourceCommit: sourceCommit as string,
				repositoryTargetId: configured.id,
				liveCommitSha,
				evidenceRefs,
			},
		},
	};
}
