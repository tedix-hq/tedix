import type { Context } from "hono";
import {
	CLOUD_PUSH_REASON,
	runnerHandoffStep,
	RUNNER_ONLY_REPOSITORY,
} from "@tedix/api-contract/utils/cloud-push";
import { contentFreeTediException, createTediLogger } from "../../../log";
import type { AppEnv } from "../../../types";
import {
	type RefusedPushCommit,
	refusedPushBundlePath,
	refusedPushCommits,
} from "../../../workstation/push-publication";
import {
	MAX_SAVED_BUNDLE_LENGTH,
	savedCommitComments,
	saveCommitOnWorkItem,
} from "./saved-commit";

const log = createTediLogger("tedi.workstation.refused-push");

export interface RefusedPushReceipt {
	repository: string;
	sha: string;
	commits: number;
	/** The Work Item that now holds the commit, or null when it was not saved. */
	savedOnWorkItem: string | null;
	message: string;
}

/**
 * Work Item comments that carry a refused commit. A runner cannot read a
 * computer's files or logs, but it can read its Work Item, and the bundle in
 * the comment restores the exact commit. Empty when the commit is too large.
 */
export function refusedPushComments(
	push: RefusedPushCommit,
	bundle: string,
	workItemId: string,
): string[] {
	if (!push.baseSha) return [];
	const file = `/tmp/tedix-refused-push-${push.sha}`;
	return savedCommitComments({
		sha: push.sha,
		bundle,
		file,
		intro: (commands) =>
			`The cloud computer's push was refused and nothing was published. ${CLOUD_PUSH_REASON} The commit ${push.sha} is saved here for a runner.\n\n${runnerHandoffStep(workItemId)}\n\nThe runner restores it by running the ${commands} in its checkout, then checks and pushes it as usual.`,
		restore: [
			`git fetch ${file}.bundle refs/tedix/refused-push/${push.sha}`,
			`git cherry-pick ${push.baseSha}..FETCH_HEAD`,
		],
	});
}

async function saveRefusedPush(
	c: Context<AppEnv>,
	push: RefusedPushCommit,
	workItemId: string,
	computerOpen: boolean,
	workAttemptId: string | null | undefined,
): Promise<boolean> {
	return saveCommitOnWorkItem(c, {
		source: "refused-push",
		sha: push.sha,
		workItemId,
		...(workAttemptId &&
			push.baseSha &&
			["https://github.com/", "ssh://github.com/", "git@github.com:"].some(
				(prefix) =>
					push.repository
						.toLowerCase()
						.replace(/\/?$/, "")
						.replace(/\.git$/, "") ===
					prefix + RUNNER_ONLY_REPOSITORY,
			) && {
				cloudHandoff: { attemptId: workAttemptId, baseSha: push.baseSha },
			}),
		comments: async () => {
			if (!computerOpen || !push.bundleLength) return [];
			const file = await c
				.get("sandbox")
				.readFileTail(refusedPushBundlePath(push.sha), MAX_SAVED_BUNDLE_LENGTH);
			return file.truncated || file.text.length !== push.bundleLength
				? []
				: refusedPushComments(push, file.text, workItemId);
		},
	});
}

/**
 * What a command's refused pushes left behind: each commit is saved on the
 * Work Item before the tedi is told, so the handoff it offers already works.
 */
export async function refusedPushReceipts(
	c: Context<AppEnv>,
	input: {
		stdout: string | undefined;
		workItemId: string | null | undefined;
		computerOpen: boolean;
		workAttemptId?: string | null;
	},
): Promise<RefusedPushReceipt[]> {
	const receipts: RefusedPushReceipt[] = [];
	for (const push of refusedPushCommits(input.stdout)) {
		let saved = false;
		if (input.workItemId && push.commits > 0)
			try {
				saved = await saveRefusedPush(
					c,
					push,
					input.workItemId,
					input.computerOpen,
					input.workAttemptId,
				);
			} catch (error) {
				log.error("Refused push could not be saved on its Work Item", {
					event: "workstation.refused_push_save_failed",
					tediId: c.get("tediConfig").id,
					outcome: "unavailable",
					error: contentFreeTediException(error),
				});
			}
		receipts.push({
			repository: push.repository,
			sha: push.sha,
			commits: push.commits,
			savedOnWorkItem: saved ? input.workItemId! : null,
			message: `${CLOUD_PUSH_REASON} Nothing was published. ${
				push.commits === 0
					? "There was no new commit to publish."
					: saved
						? `Commit ${push.sha} is saved on Work Item ${input.workItemId}, where a runner can restore it. Where cloud publishing is on, Tedix checks and publishes it after this run; otherwise: ${runnerHandoffStep(input.workItemId!)}`
						: `Commit ${push.sha} is kept in this computer's checkout, but it could not be saved on a Work Item, so a runner cannot read it yet. Report the commit and its changed files to the person.`
			} Do not retry the push. Tell the person it is not published and offer that handoff.`,
		});
	}
	return receipts;
}
