import type { Context } from "hono";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	addWorkItemCommentIfAbsent,
	getWorkItemCommentById,
} from "@tedix/db/queries/work-items/comments";
import { coreStoreReady } from "../../../core-store";
import { contentFreeTediException, createTediLogger } from "../../../log";
import type { AppEnv } from "../../../types";
import type { WorkstationRecoveryCheckpointResult } from "../../../workstation/recovery-checkpoint";

const log = createTediLogger("tedi.workstation.saved-commit");

/** One gateway reply shows about 12,000 characters, so a part must fit in it. */
const PART_LENGTH = 9_000;
const MAX_PARTS = 6;
export const MAX_SAVED_BUNDLE_LENGTH = MAX_PARTS * PART_LENGTH;

/**
 * Work Item comments that carry a commit out of a cloud computer. A runner
 * cannot read a computer's files or its saved copy, but it can read its Work
 * Item. Empty when the bundle is too large.
 */
export function savedCommitComments(input: {
	sha: string;
	/** Base64 of the Git bundle. */
	bundle: string;
	/** Path without a suffix that the commands write to. */
	file: string;
	intro: (commands: string) => string;
	/** Commands that run once `${file}.bundle` exists. */
	restore: string[];
}): string[] {
	const { bundle, file, sha } = input;
	// The text goes into commands a runner executes, so only base64 may pass.
	if (!/^[A-Za-z0-9+/]+=*$/.test(bundle)) return [];
	const lines = bundle.match(/.{1,100}/g) ?? [];
	const perPart = Math.floor(PART_LENGTH / 101);
	const total = Math.ceil(lines.length / perPart);
	if (total < 1 || total > MAX_PARTS) return [];
	return Array.from({ length: total }, (_, index) =>
		[
			index === 0
				? input.intro(
						total === 1
							? "commands"
							: `commands in these ${total} comments in order`,
					)
				: `Saved commit ${sha}, part ${index + 1} of ${total}.`,
			"",
			"```sh",
			`cat ${index === 0 ? ">" : ">>"} ${file}.base64 <<'COMMIT'`,
			...lines.slice(index * perPart, (index + 1) * perPart),
			"COMMIT",
			...(index === total - 1
				? [`base64 -d < ${file}.base64 > ${file}.bundle`, ...input.restore]
				: []),
			"```",
		].join("\n"),
	);
}

/** Saves the comments once per Work Item and commit; true when they are there. */
export async function saveCommitOnWorkItem(
	c: Context<AppEnv>,
	input: {
		source: "refused-push" | "unrestored-commit";
		sha: string;
		workItemId: string;
		cloudHandoff?: { attemptId: string; baseSha: string };
		/** Read only when the commit is not saved yet. */
		comments: () => Promise<string[]>;
	},
): Promise<boolean> {
	const { sha, source, workItemId } = input;
	const { id: tediId, organizationId } = c.get("tediConfig");
	if (!organizationId || !coreStoreReady(c.env)) return false;
	const db = coreDb(c.env);
	const scope = { orgId: organizationId, workItemId };
	const commentId = (part: number) =>
		[
			source,
			workItemId,
			...(input.cloudHandoff ? [input.cloudHandoff.attemptId] : []),
			sha,
			part,
		].join(":");
	// The last part is written last, so it proves the others are there.
	const saved = await getWorkItemCommentById(db, commentId(0), scope);
	const savedParts = Number(saved?.metadata?.parts);
	if (
		saved &&
		(savedParts === 1 ||
			(await getWorkItemCommentById(db, commentId(savedParts - 1), scope)))
	)
		return true;
	const bodies = await input.comments();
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
				source:
					source === "refused-push"
						? "refused-cloud-push"
						: "unrestored-commit",
				commitSha: sha,
				...(input.cloudHandoff && { cloudHandoff: input.cloudHandoff }),
				part: index + 1,
				parts: bodies.length,
			},
			createdAt: new Date(now + index).toISOString(),
			recordActivity: true,
		});
	return bodies.length > 0;
}

export function unrestoredCommitComments(
	input: { sha: string; startSha: string; reason: string },
	bundle: string,
): string[] {
	const file = `/tmp/tedix-saved-commit-${input.sha}`;
	return savedCommitComments({
		sha: input.sha,
		bundle,
		file,
		intro: (commands) =>
			`The computer could not reopen this task's saved work, because its start commit ${input.startSha} could not be fetched.${input.reason} The saved commit ${input.sha} is kept here. Uncommitted changes are not part of it.\n\nTo restore it, run the ${commands} in a checkout of the same repository that has the start commit.`,
		restore: [
			`git cat-file -e ${input.startSha} || git fetch origin ${input.startSha}`,
			`git fetch ${file}.bundle HEAD`,
			`git cherry-pick ${input.startSha}..FETCH_HEAD`,
		],
	});
}

/** The reason a person reads when the start of the saved work is unavailable. */
export async function saveUnrestoredCommit(
	c: Context<AppEnv>,
	result: WorkstationRecoveryCheckpointResult,
	resumeError: string | undefined,
): Promise<string> {
	const { baseCommit: sha, bundleKey, missingStartSha: startSha } = result;
	const reason = resumeError ? ` Git said: ${resumeError}` : "";
	const workItemId = c.get("workstationRuntimeSelection")?.workItemId;
	let saved = false;
	if (workItemId && bundleKey && sha && startSha)
		try {
			saved = await saveCommitOnWorkItem(c, {
				source: "unrestored-commit",
				sha,
				workItemId,
				comments: async () => {
					const object = await c.env.TEDI_STORAGE?.get(bundleKey);
					return object && object.size <= MAX_SAVED_BUNDLE_LENGTH
						? unrestoredCommitComments(
								{ sha, startSha, reason },
								await object.text(),
							)
						: [];
				},
			});
		} catch (error) {
			log.error("Unrestored commit could not be saved on its Work Item", {
				event: "workstation.unrestored_commit_save_failed",
				tediId: c.get("tediConfig").id,
				outcome: "unavailable",
				error: contentFreeTediException(error),
			});
		}
	const kept = !bundleKey
		? "The saved changes are not lost: they stay in this task's saved copy."
		: saved
			? `The saved commit ${sha} is not lost: it is on Work Item ${workItemId}, with the commands that restore it.`
			: `The saved commit ${sha} is not lost: it stays in this task's saved copy.`;
	return `this task's saved work starts from commit ${startSha}, and that commit could not be fetched from the repository. ${kept} Opening the computer again tries the fetch again.${reason}`;
}
