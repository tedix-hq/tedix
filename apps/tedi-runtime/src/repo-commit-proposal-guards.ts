import type { RepoCommitExactTreeValidation } from "@tedix/api-contract/schemas/repo-commit-write";
import type { ScopedComputerWorkspace } from "./computer-workspace-scope";
import { readReviewedRepoBase } from "./repo-commit";
import type { RepoCommitGateVerdict } from "./repo-commit-gate";
import {
	renderRepoCommitPrivateScanRefusal,
	type RepoCommitPrivateScanEnv,
	scanRepoCommitPrivateRules,
} from "./repo-commit-private-scan";
import { repoCommitProposalFilesMatch } from "./repo-commit-proposal-changes";
import type { RepoSnapshotInput } from "./repo-commit-snapshot";
import type { WorkstationTurnContext } from "./workstation-turn-context";

export async function guardRepoCommitProposal(
	input: RepoSnapshotInput & {
		orgId: string;
		message: string;
		baseRef: string;
	},
	deps: {
		env: RepoCommitPrivateScanEnv;
		runGate: (
			input: RepoSnapshotInput,
			turnContext: WorkstationTurnContext | null,
		) => Promise<RepoCommitGateVerdict>;
		turnContext: WorkstationTurnContext | null;
		git: Parameters<typeof readReviewedRepoBase>[0]["git"];
		workspace: Pick<ScopedComputerWorkspace["workspace"], "readFile">;
	},
): Promise<
	| { ok: true; validation: RepoCommitExactTreeValidation }
	| {
			ok: false;
			error: "push_gate_failed";
			gateOutput: string;
			instruction: string;
	  }
	| { ok: false; error: "repo_validation_stale"; instruction: string }
> {
	const {
		orgId,
		owner,
		repo,
		message,
		changes,
		baseSha,
		baseRef,
		sourceScope,
	} = input;
	// Keep private customer rules outside the shared workstation.
	const privateScan = scanRepoCommitPrivateRules(deps.env, {
		orgId,
		owner,
		repo,
		message,
		changes,
	});
	if (!privateScan.ok)
		return {
			ok: false,
			error: "push_gate_failed",
			gateOutput: renderRepoCommitPrivateScanRefusal(privateScan),
			instruction:
				"The private scan refused these changes. Fix the cause and propose again; do not retry unchanged.",
		};

	const gate = await deps.runGate(
		{ owner, repo, baseSha, changes, sourceScope },
		deps.turnContext,
	);
	if (!gate.ok || !gate.validation)
		return {
			ok: false,
			error: "push_gate_failed",
			gateOutput: gate.output,
			instruction: gate.ran
				? "The repo gates refused these changes. Fix the cause and propose again; do not retry unchanged."
				: "The repo gate did not run. Restore the validation surface or use native Git with its pre-push hook; do not retry unchanged.",
		};

	if (
		(await readReviewedRepoBase({ owner, repo, baseRef, git: deps.git })) !==
			baseSha ||
		!(await repoCommitProposalFilesMatch(changes, deps.workspace))
	)
		return {
			ok: false,
			error: "repo_validation_stale",
			instruction:
				"The checkout changed during validation. Validate and propose the current files again.",
		};

	return { ok: true, validation: gate.validation };
}
