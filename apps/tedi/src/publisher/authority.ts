import { isRunnerOnlyRepository } from "@tedix/api-contract/utils/cloud-push";
import type { DbClient } from "@tedix/db/client";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { getWorkAttemptRepositoryAdmission } from "@tedix/db/queries/work-items/attempt-repository";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { readSavedCloudPush } from "@tedix/db/queries/work-items/cloud-push-handoff";
import { getWorkItemCommentById } from "@tedix/db/queries/work-items/comments";
import { organizationLetsTedisPublish } from "@tedix/db/queries/work-items/tedi-publication-policy";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { configuredRepository } from "../routes/github-credential-authority";
import { savedBundle } from "./candidate";
import type { Authority } from "./publish";

export interface PublicationRequest {
	organizationId: string;
	tediId: string;
	workItemId: string;
	attemptId: string;
}

const ACTIVE_STATES = new Set(["running", "waiting", "retrying"]);

const no = (reason: string): Authority => ({ ok: false, reason });

/** The newest Attempt of the Work; a runner that holds the Work would be newer. */
export async function latestAttempt(db: DbClient, input: PublicationRequest) {
	const [latest] = (
		await listWorkItemAttempts(db, {
			orgId: input.organizationId,
			workItemId: input.workItemId,
			limit: 1,
		})
	).data;
	return latest?.id === input.attemptId &&
		latest.executorType === "tedi" &&
		latest.executorId === input.tediId &&
		ACTIVE_STATES.has(latest.runtimeState)
		? latest
		: null;
}

/** Everything a publication needs to be allowed, read from stored records only. */
export async function readPublicationAuthority(
	db: DbClient,
	input: PublicationRequest,
): Promise<Authority> {
	const [organization, tedi, item, attempt] = await Promise.all([
		getOrganizationById(db, input.organizationId),
		getTediByIdForOrganization(db, input.tediId, input.organizationId),
		getWorkItemById(db, input.workItemId, input.organizationId),
		latestAttempt(db, input),
	]);
	const controls = (
		organization?.metadata as {
			githubWorkstationCredentials?: {
				enabled?: boolean;
				cloudPublish?: boolean;
				allowedInstallationIds?: number[];
				disabledInstallationIds?: number[];
				disabledRepositoryIds?: number[];
			};
		} | null
	)?.githubWorkstationCredentials;
	if (controls?.enabled !== true || controls.cloudPublish !== true)
		return no("Cloud publishing is switched off.");
	const repo = tedi?.repoConfig;
	const repository = configuredRepository(repo?.repoUrl);
	const installationId = repo?.githubInstallationId;
	const repositoryId = repo?.githubRepositoryId;
	if (
		!tedi ||
		tedi.status !== "active" ||
		tedi.retiredAt ||
		repo?.githubAppEnabled !== true ||
		!repository ||
		!isRunnerOnlyRepository(repository) ||
		!installationId ||
		!repositoryId ||
		!controls.allowedInstallationIds?.includes(installationId) ||
		controls.disabledInstallationIds?.includes(installationId) ||
		controls.disabledRepositoryIds?.includes(repositoryId)
	)
		return no("The tedi's repository access does not allow publishing.");
	if (!item || !attempt)
		return no("Another run holds this Work, or the saved Attempt has ended.");
	const handoff = await readSavedCloudPush(db, item, attempt);
	if (!handoff)
		return no(
			"The Work, its version or its state no longer allows publishing.",
		);
	const autonomyClass = attempt.metadata.autonomyClass;
	if (
		!(await organizationLetsTedisPublish(
			db,
			input.organizationId,
			typeof autonomyClass === "string" ? autonomyClass : undefined,
		))
	)
		return no("The organization does not let tedis work on their own.");
	const bodies: string[] = [];
	for (let part = 0; part < handoff.parts; part++) {
		const comment = await getWorkItemCommentById(
			db,
			[
				"refused-push",
				input.workItemId,
				input.attemptId,
				handoff.commitSha,
				part,
			].join(":"),
			{ orgId: input.organizationId, workItemId: input.workItemId },
		);
		if (comment?.authorType !== "tedi" || comment.authorId !== input.tediId)
			return no("The saved commit could not be read from the Work Item.");
		bodies.push(comment.body);
	}
	const bundle = savedBundle(bodies);
	if (!bundle)
		return no("The saved commit could not be read from the Work Item.");
	return {
		ok: true,
		handoff,
		bundle,
		repository: { installationId, repositoryId, repository },
	};
}

/**
 * The saved commit for a runner, also when the Work changed since it was saved:
 * the runner reads the current Work before it applies the commit.
 */
export async function readRunnerHandoff(
	db: DbClient,
	input: PublicationRequest,
) {
	const [item, attempt] = await Promise.all([
		getWorkItemById(db, input.workItemId, input.organizationId),
		latestAttempt(db, input),
	]);
	if (!item || !attempt) return;
	const admission = await getWorkAttemptRepositoryAdmission(db, attempt);
	if (admission?.workItemVersion == null) return;
	const saved = await readSavedCloudPush(
		db,
		{
			...item,
			version: admission.workItemVersion,
			admissionSpecRevision: admission.admissionSpecRevision!,
		},
		attempt,
	);
	return saved && { ...saved, workVersion: item.version };
}
