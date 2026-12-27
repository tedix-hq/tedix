import type { Context } from "hono";
import {
	CLOUD_PUSH_REASON,
	runnerHandoffStep,
} from "@tedix/api-contract/utils/cloud-push";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	addWorkItemCommentIfAbsent,
	getWorkItemCommentById,
} from "@tedix/db/queries/work-items/comments";
import { coreStoreReady } from "../../../core-store";
import { contentFreeTediException, createTediLogger } from "../../../log";
import type { AppEnv } from "../../../types";
import {
	type RefusedPushCommit,
	refusedPushBundlePath,
	refusedPushCommits,
} from "../../../workstation/push-publication";

const log = createTediLogger("tedi.workstation.refused-push");

/** One gateway reply shows about 12,000 characters, so a part must fit in it. */
const PART_LENGTH = 9_000;
const MAX_PARTS = 6;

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
	// The text goes into commands a runner executes, so only base64 may pass.
	if (!/^[A-Za-z0-9+/]+=*$/.test(bundle)) return [];
	const lines = bundle.match(/.{1,100}/g) ?? [];
	const perPart = Math.floor(PART_LENGTH / 101);
	const total = Math.ceil(lines.length / perPart);
	if (!push.baseSha || total < 1 || total > MAX_PARTS) return [];
	const file = `/tmp/tedix-refused-push-${push.sha}`;
	return Array.from({ length: total }, (_, index) => {
		const last = index === total - 1;
		return [
			index === 0
				? `The cloud computer's push was refused and nothing was published. ${CLOUD_PUSH_REASON} The commit ${push.sha} is saved here for a runner.\n\n${runnerHandoffStep(workItemId)}\n\nThe runner restores it by running the ${total === 1 ? "commands" : `commands in these ${total} comments in order`} in its checkout, then checks and pushes it as usual.`
				: `Saved commit ${push.sha}, part ${index + 1} of ${total}.`,
			"",
			"```sh",
			`cat ${index === 0 ? ">" : ">>"} ${file}.base64 <<'COMMIT'`,
			...lines.slice(index * perPart, (index + 1) * perPart),
			"COMMIT",
			...(last
				? [
						`base64 -d < ${file}.base64 > ${file}.bundle`,
						`git fetch ${file}.bundle refs/tedix/refused-push/${push.sha}`,
						`git cherry-pick ${push.baseSha}..FETCH_HEAD`,
					]
				: []),
			"```",
		].join("\n");
	});
}

async function saveRefusedPush(
	c: Context<AppEnv>,
	push: RefusedPushCommit,
	workItemId: string,
	computerOpen: boolean,
): Promise<boolean> {
	const { id: tediId, organizationId } = c.get("tediConfig");
	if (!organizationId || !coreStoreReady(c.env)) return false;
	const db = coreDb(c.env);
	const commentId = (part: number) =>
		`refused-push:${workItemId}:${push.sha}:${part}`;
	// The last part is written last, so it proves the others are there.
	const saved = await getWorkItemCommentById(db, commentId(0), {
		orgId: organizationId,
		workItemId,
	});
	const savedParts = Number(saved?.metadata?.parts);
	if (
		saved &&
		(savedParts === 1 ||
			(await getWorkItemCommentById(db, commentId(savedParts - 1), {
				orgId: organizationId,
				workItemId,
			})))
	)
		return true;
	if (!computerOpen || !push.bundleLength) return false;
	const file = await c
		.get("sandbox")
		.readFileTail(refusedPushBundlePath(push.sha), MAX_PARTS * PART_LENGTH);
	if (file.truncated || file.text.length !== push.bundleLength) return false;
	const bodies = refusedPushComments(push, file.text, workItemId);
	const now = Date.now();
	for (const [index, body] of bodies.entries())
		await addWorkItemCommentIfAbsent(db, {
			id: commentId(index),
			workItemId,
			orgId: organizationId,
			authorType: "tedi",
			authorId: tediId,
			body,
			metadata: {
				source: "refused-cloud-push",
				commitSha: push.sha,
				part: index + 1,
				parts: bodies.length,
			},
			createdAt: new Date(now + index).toISOString(),
			recordActivity: true,
		});
	return bodies.length > 0;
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
						? `Commit ${push.sha} is saved on Work Item ${input.workItemId}, where a runner can restore it. ${runnerHandoffStep(input.workItemId!)}`
						: `Commit ${push.sha} is kept in this computer's checkout, but it could not be saved on a Work Item, so a runner cannot read it yet. Report the commit and its changed files to the person.`
			} Do not retry the push. Tell the person it is not published and offer that handoff.`,
		});
	}
	return receipts;
}
