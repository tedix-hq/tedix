import type {
	KernelAcceptanceCheck,
	KernelAcceptanceObservation,
} from "@tedix/api-contract/schemas/kernel-request";
import {
	KernelReconcileDeferred,
	checkKernelReconcileDeadline,
} from "./request-reconcile-budget";

export {
	advanceKernelRequest,
	kernelRequestAcceptanceReport,
	kernelRequestReportMessageId,
	kernelWorkOrder,
	receivedKernelRequest,
	type KernelRequestEvent,
} from "./request-state-machine";

export interface KernelAcceptanceReader {
	canonicalCommit?(sha: string): Promise<string>;
	/** Confirms source reply delivery only, never correctness or an outside action. */
	readHomeResponse?(): Promise<{ attemptId: string; receiptRef: string }>;
	/** Must enforce the source viewer's current workspace ACL. */
	readFullOutputRevision(
		check: Extract<KernelAcceptanceCheck, { kind: "os_output_revision" }>,
	): Promise<{ revisionId: string; evidenceRef: string }>;
	/** Configured trusted target reader; never consumes a child's claimed success. */
	readRepositoryDelivery(
		check: Extract<KernelAcceptanceCheck, { kind: "repository_delivery" }>,
	): Promise<{
		mainSha: string;
		shipSha: string;
		shipStatus: string;
		liveSha: string;
		surface: string;
		evidenceRefs: string[];
	}>;
	/** Reads recorded main pushes and the deployed revision; never the executor's claim. */
	readWorkCommitDelivery?(
		check: Extract<KernelAcceptanceCheck, { kind: "work_commit_delivery" }>,
	): Promise<{
		status: "pass" | "fail" | "unknown";
		observedVersion: string | null;
		evidenceRefs: string[];
		limitations: string | null;
	}>;
}

/** The caller supplies bounded adapter deadlines; unavailable targets remain unknown. */
export async function runKernelAcceptanceChecks(
	checks: KernelAcceptanceCheck[],
	reader: KernelAcceptanceReader,
	now: () => string,
): Promise<KernelAcceptanceObservation[]> {
	const observations: KernelAcceptanceObservation[] = [];
	for (const [checkIndex, check] of checks.entries()) {
		const inputDigest = Array.from(
			new Uint8Array(
				await crypto.subtle.digest(
					"SHA-256",
					new TextEncoder().encode(JSON.stringify(check)),
				),
			),
		)
			.map((b) => b.toString(16).padStart(2, "0"))
			.join("");
		const base = { checkerVersion: 1 as const, checkIndex, inputDigest };
		try {
			if (check.kind === "os_output_revision") {
				const result = await reader.readFullOutputRevision(check);
				observations.push({
					...base,
					status: result.revisionId === check.revisionId ? "pass" : "fail",
					observedVersion: result.revisionId,
					checkedAt: now(),
					evidenceRefs: [result.evidenceRef],
					limitations: null,
				});
			} else if (check.kind === "home_response") {
				if (!reader.readHomeResponse)
					throw new Error("Home reader unavailable");
				const result = await reader.readHomeResponse();
				observations.push({
					...base,
					status: "pass",
					observedVersion: result.attemptId,
					checkedAt: now(),
					evidenceRefs: [result.receiptRef],
					limitations:
						"Confirms durable Home reply delivery only; not factual correctness or external target state",
				});
			} else if (check.kind === "work_commit_delivery") {
				if (!reader.readWorkCommitDelivery)
					throw new Error("Commit delivery reader unavailable");
				const result = await reader.readWorkCommitDelivery(check);
				observations.push({ ...base, ...result, checkedAt: now() });
			} else {
				const result = await reader.readRepositoryDelivery(check);
				const canonical =
					reader.canonicalCommit ?? (async (sha: string) => sha);
				const [expected, main, ship, live] = await Promise.all(
					[check.commitSha, result.mainSha, result.shipSha, result.liveSha].map(
						canonical,
					),
				);
				const pass =
					main === expected &&
					ship === expected &&
					result.shipStatus === "success" &&
					live === expected &&
					result.surface === check.surface;
				observations.push({
					...base,
					status: pass ? "pass" : "fail",
					observedVersion: result.liveSha,
					checkedAt: now(),
					evidenceRefs: result.evidenceRefs,
					limitations: null,
				});
			}
		} catch (error) {
			checkKernelReconcileDeadline();
			if (error instanceof KernelReconcileDeferred) throw error;
			observations.push({
				...base,
				status: "unknown",
				observedVersion: null,
				checkedAt: now(),
				evidenceRefs: [],
				limitations: "Trusted target reader unavailable or access denied",
			});
		}
	}
	return observations;
}
