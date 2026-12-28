import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	KernelAcceptanceCheck,
	KernelRequestPolicy,
} from "@tedix/api-contract/schemas/kernel-request";
import {
	WorkAttemptSettlementSchema,
	workSettlementCommits,
} from "@tedix/api-contract/schemas/work-attempts";
import { createCommitResolver } from "@tedix/db/queries/git-commit-aliases";
import { findRepositoryPushObservations } from "@tedix/db/queries/repository-push-observations";
import type { WorkAttempt } from "@tedix/db/schema/work-attempts";
import type { BaseContext } from "../rpc/orpc";
import type { KernelAcceptanceReader } from "./request-coordinator";
import {
	KernelReconcileDeferred,
	checkKernelReconcileDeadline,
} from "./request-reconcile-budget";
import { readConfiguredRepositoryDelivery } from "./request-target-readers";

const SHA = /^[a-f0-9]{40}$/;
/** A pushed observation older than this cannot prove or disprove a new delivery. */
const PUSH_LOOKBACK_MS = 14 * 86_400_000;

function settledCommitShas(metadata: Record<string, JsonValue>) {
	const settlement = WorkAttemptSettlementSchema.safeParse(
		metadata.settlement,
	).data;
	const commitShas = [
		...new Set(
			workSettlementCommits(settlement).map((sha) => sha.toLowerCase()),
		),
	].slice(0, 20);
	const base =
		typeof metadata.baseSha === "string"
			? metadata.baseSha.trim().toLowerCase()
			: "";
	return { commitShas, baseSha: SHA.test(base) ? base : null };
}

export function deliveryChecks(
	attempt: WorkAttempt,
	workKind: string,
): KernelAcceptanceCheck[] | null {
	if (attempt.outcome !== "succeeded") return [];
	const { commitShas, baseSha } = settledCommitShas(attempt.metadata);
	if (commitShas.length)
		return commitShas.map((commitSha) => ({
			kind: "work_commit_delivery" as const,
			commitSha,
			baseSha,
		}));
	return workKind === "coding"
		? [{ kind: "work_commit_delivery", commitSha: null, baseSha }]
		: null;
}

const notApplicable = async (): Promise<never> => {
	throw new Error("Not a dispatcher delivery check");
};

/**
 * Pass needs three recorded facts: the SHA reached main after this Attempt
 * started (and outside its base), and the deployed revision's push is at or
 * after it. Main moving past the SHA still passes. A missing settlement SHA
 * fails immediately; missing delivery observations can wait for the window.
 */
export function workCommitDeliveryReader(
	context: BaseContext,
	scope: { organizationId: string },
	attempt: Pick<WorkAttempt, "startedAt" | "finishedAt" | "heartbeatAt">,
	delivery: NonNullable<KernelRequestPolicy["workAttemptDelivery"]>,
	policy?: KernelRequestPolicy,
): KernelAcceptanceReader {
	return {
		readFullOutputRevision: notApplicable,
		readRepositoryDelivery: notApplicable,
		async readWorkCommitDelivery(check) {
			if (check.commitSha === null)
				return {
					status: "fail",
					observedVersion: null,
					evidenceRefs: [],
					limitations: "The settlement recorded no commit",
				};
			const resolver = createCommitResolver(context.db);
			const sha = await resolver.canonicalCommit(check.commitSha);
			const baseSha = check.baseSha
				? await resolver.canonicalCommit(check.baseSha)
				: null;
			const deployed = String(context.env?.GIT_SHA ?? "").toLowerCase();
			const deployedSha = SHA.test(deployed)
				? await resolver.canonicalCommit(deployed)
				: null;
			const rows = await findRepositoryPushObservations(context.db, {
				orgId: scope.organizationId,
				projectId: delivery.observerProjectId,
				shas: [sha, baseSha, deployedSha].filter((s): s is string => !!s),
				since: new Date(
					Date.parse(attempt.startedAt) - PUSH_LOOKBACK_MS,
				).toISOString(),
			});
			const carrying = (target: string) =>
				rows.find((r) => r.sha === target || r.commitShas.includes(target));
			const landed = carrying(sha);
			const refs = (...found: (typeof landed)[]) =>
				found.flatMap((r) =>
					r
						? [
								`repository-observation:${r.id}`,
								...(r.evidenceUrl ? [r.evidenceUrl] : []),
							]
						: [],
				);
			const elapsed =
				Date.now() >
				Date.parse(attempt.finishedAt ?? attempt.heartbeatAt) +
					delivery.verifyWindowMs;
			const pending = (why: string, ...found: (typeof landed)[]) => ({
				status: elapsed ? ("fail" as const) : ("unknown" as const),
				observedVersion: deployedSha,
				evidenceRefs: refs(...found),
				limitations: elapsed ? `${why} within the verification window` : why,
			});
			const fail = (why: string) => ({
				status: "fail" as const,
				observedVersion: deployedSha,
				evidenceRefs: refs(landed),
				limitations: why,
			});
			if (!landed) return pending("Commit not observed on main");
			if (Date.parse(landed.createdAt) < Date.parse(attempt.startedAt))
				return fail("Commit was already on main before this Attempt started");
			const base = baseSha ? carrying(baseSha) : undefined;
			if (
				baseSha === sha ||
				(base && Date.parse(landed.createdAt) <= Date.parse(base.createdAt))
			)
				return fail("Commit is contained in the Attempt's base revision");
			if (!deployedSha) return pending("Deployed revision unavailable", landed);
			const live = carrying(deployedSha);
			if (
				!live ||
				(live.id !== landed.id &&
					!live.commitShas.includes(sha) &&
					live.beforeSha !== landed.sha)
			)
				return pending(
					"Commit is on main but not yet in the deployed revision",
					landed,
				);
			let shipRefs: string[] = [];
			if (delivery.completion) {
				const target = policy?.repositoryTargets.find(
					(t) => t.id === delivery.completion!.repositoryTargetId,
				);
				if (!target || !policy)
					return pending("Managed Ship target unavailable", landed, live);
				try {
					const ship = await readConfiguredRepositoryDelivery(
						context,
						scope.organizationId,
						policy,
						{
							kind: "repository_delivery",
							targetId: target.id,
							surface: target.surface,
							commitSha: deployedSha,
						},
					);
					if (
						ship.shipStatus !== "success" ||
						ship.shipSha !== deployedSha ||
						ship.liveSha !== deployedSha ||
						ship.surface !== target.surface
					)
						return pending(
							"Managed Ship does not verify the deployed revision",
							landed,
							live,
						);
					shipRefs = ship.evidenceRefs;
				} catch (error) {
					checkKernelReconcileDeadline();
					if (error instanceof KernelReconcileDeferred) throw error;
					return pending("Managed Ship unavailable or not green", landed, live);
				}
			}
			return {
				status: "pass" as const,
				observedVersion: deployedSha,
				evidenceRefs: [
					...refs(landed, live === landed ? undefined : live),
					...shipRefs,
				],
				limitations:
					"Deployed revision is this API Worker's build; main ancestry comes from recorded pushes",
			};
		},
	};
}
