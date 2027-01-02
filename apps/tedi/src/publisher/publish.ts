import type { CloudPushHandoff } from "@tedix/api-contract/utils/cloud-push";
import { type Candidate, refuseCandidate } from "./candidate";

/** How often the change is moved onto a newer main and checked again. */
export const MAX_ROUNDS = 3;

export interface PublicationCheck {
	name: string;
	result: "passed" | "failed";
}

export type Authority =
	| {
			ok: true;
			handoff: CloudPushHandoff;
			bundle: string;
			repository: {
				installationId: number;
				repositoryId: number;
				repository: string;
			};
	  }
	| { ok: false; reason: string };

export type Checked =
	| { ok: true; candidate: Candidate; checks: PublicationCheck[] }
	| { ok: false; reason: string; checks: PublicationCheck[] };

export interface PublisherSteps {
	/** Read fresh every time; a read that fails throws. */
	authority(round: number, before: "checks" | "push"): Promise<Authority>;
	/** Restore, rule checks, private scan and repository checks. */
	check(round: number, authority: Authority & { ok: true }): Promise<Checked>;
	/** Runs after the check computer is gone. */
	push(
		round: number,
		authority: Authority & { ok: true },
		candidate: Candidate,
	): Promise<"published" | "moved" | "refused">;
}

export type Publication =
	| {
			published: true;
			commits: string[];
			savedSha: string;
			checks: PublicationCheck[];
	  }
	| { published: false; reason: string; checks: PublicationCheck[] };

/** Every path that is not a confirmed push ends as "not published". */
export async function publishSavedCommit(
	steps: PublisherSteps,
	workItemId: string,
	protectedPattern: string,
): Promise<Publication> {
	let checks: PublicationCheck[] = [];
	const refused = (reason: string): Publication => ({
		published: false,
		reason,
		checks,
	});
	try {
		for (let round = 1; round <= MAX_ROUNDS; round++) {
			const before = await steps.authority(round, "checks");
			if (!before.ok) return refused(before.reason);
			const checked = await steps.check(round, before);
			checks = checked.checks;
			if (!checked.ok) return refused(checked.reason);
			const problem = refuseCandidate(
				checked.candidate,
				workItemId,
				before.handoff.attemptId,
				protectedPattern,
			);
			if (problem) return refused(problem);
			const again = await steps.authority(round, "push");
			if (!again.ok) return refused(again.reason);
			if (again.handoff.commitSha !== before.handoff.commitSha)
				return refused("The saved commit changed while it was checked.");
			const result = await steps.push(round, again, checked.candidate);
			if (result === "published")
				return {
					published: true,
					commits: checked.candidate.commits.map((commit) => commit.sha),
					savedSha: before.handoff.commitSha,
					checks,
				};
			if (result !== "moved") return refused("GitHub did not take the push.");
		}
		return refused("main kept moving while the change was checked.");
	} catch {
		return refused("A step of the publisher could not be read or finished.");
	}
}
