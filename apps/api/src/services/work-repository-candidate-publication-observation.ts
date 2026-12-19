import type {
	RepositoryCandidatePreparation,
	RepositoryCandidatePublicationObservation,
} from "@tedix/api-contract/schemas/repository-candidate";
import {
	verifiedRepository,
	within,
	type CandidatePublicationIO,
} from "./work-repository-candidate-publication-io";
import {
	repositoryCandidatePublicationRecord,
	requireThat,
	validateRepositoryCandidatePreparation,
	type CandidatePublicationScope,
} from "./work-repository-candidate-publication-validation";
import { RepositoryCandidateError } from "./work-repository-draft";

export async function observeRepositoryCandidatePublication(
	repo: ArtifactsRepo,
	p: RepositoryCandidatePreparation,
	prior: "acknowledged" | "observed" | null,
	effect: RepositoryCandidatePublicationObservation["effect"],
	cleanup: RepositoryCandidatePublicationObservation["cleanup"],
	at: number,
): Promise<RepositoryCandidatePublicationObservation> {
	let headRevision: string | null = null,
		objectPresent: boolean | null = null;
	try {
		const [head] = await within(
			() =>
				repo.log({ ref: p.targetRef.slice("refs/heads/".length), limit: 1 }),
			at,
		);
		if (head && /^[a-f0-9]{40}$/.test(head.hash)) headRevision = head.hash;
	} catch {
		/* Missing readback cannot establish publication. */
	}
	try {
		const object = await within(() => repo.readCommit(p.commitRevision), at);
		objectPresent =
			!!object &&
			object.hash === p.commitRevision &&
			object.treeHash === p.treeRevision &&
			(p.unchanged ||
				(object.parents.length === 1 &&
					object.parents[0] === p.descriptor.baseRevision)) &&
			(p.unchanged ||
				(object.message === p.recipe.message.replace(/\n$/, "") &&
					object.author.name === p.recipe.author.name &&
					object.author.email === p.recipe.author.email &&
					object.authoredAt === p.recipe.author.timestamp &&
					object.committer.name === p.recipe.committer.name &&
					object.committer.email === p.recipe.committer.email &&
					object.committedAt === p.recipe.committer.timestamp));
	} catch {
		/* Object availability alone never establishes a ref update. */
	}
	const actual = p.unchanged
		? "unchanged"
		: effect === "acknowledged" || prior === "acknowledged"
			? "acknowledged"
			: prior === "observed" ||
				  (headRevision === p.commitRevision && objectPresent)
				? "observed"
				: effect;
	return {
		effect: actual,
		headRevision,
		objectPresent,
		superseded:
			(actual === "acknowledged" || actual === "observed") &&
			headRevision !== null &&
			headRevision !== p.commitRevision,
		cleanup,
		observedAt: new Date().toISOString(),
	};
}

export async function persistObservation(
	io: Pick<CandidatePublicationIO, "observe">,
	p: RepositoryCandidatePreparation,
	o: RepositoryCandidatePublicationObservation,
	at: number,
) {
	try {
		await within(() => io.observe(p, o), at);
		return true;
	} catch {
		return false;
	}
}

/** Historical reconciliation reads the provider and appends facts; it never mints or sends Git. */
export async function reconcileRepositoryCandidatePublication(
	io: Pick<CandidatePublicationIO, "artifacts" | "priorEffect" | "observe">,
	scope: CandidatePublicationScope,
	finalAt = Date.now() + 30_000,
) {
	const at = finalAt - 5_000,
		record = repositoryCandidatePublicationRecord(scope.attempt);
	requireThat(record, "This Attempt has no prepared repository publication");
	const repository = await validateRepositoryCandidatePreparation(
		record.preparation,
		scope,
	);
	let prior: "acknowledged" | "observed" | null = null;
	try {
		prior = await within(() => io.priorEffect(record.preparation), at);
	} catch {
		/* Provider facts can still be observed without the prior evidence read. */
	}
	let observation: RepositoryCandidatePublicationObservation = {
		effect: prior ?? (record.attemptedAt ? "unknown" : "prepared"),
		headRevision: null,
		objectPresent: null,
		superseded: false,
		cleanup: "not_minted",
		observedAt: new Date().toISOString(),
	};
	try {
		const { repo } = await verifiedRepository(io.artifacts, repository, at);
		try {
			observation = await observeRepositoryCandidatePublication(
				repo,
				record.preparation,
				prior,
				observation.effect,
				"not_minted",
				at,
			);
		} finally {
			repo[Symbol.dispose]();
		}
	} catch (error) {
		if (error instanceof RepositoryCandidateError) throw error;
	}
	const evidenceRecorded = await persistObservation(
		io,
		record.preparation,
		observation,
		finalAt,
	);
	return { record, observation, evidenceRecorded };
}
