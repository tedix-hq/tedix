import type {
	RepositoryCandidatePreparation,
	RepositoryCandidatePublicationObservation,
	RepositoryCandidatePublicationRecord,
	RepositoryCandidateState,
} from "@tedix/api-contract/schemas/repository-candidate";
import type { WorkAttemptRepository } from "@tedix/api-contract/schemas/work-attempts";
import type {
	buildCandidateCommit,
	sendCandidateCommit,
} from "./repository-candidate-git";
import { workAttemptRepositoryDescriptionPrefix } from "./work-artifacts-repository-description";
import {
	requireThat,
	type CandidatePublicationScope,
} from "./work-repository-candidate-publication-validation";
import { RepositoryCandidateError } from "./work-repository-draft";

export interface CandidatePublicationIO {
	artifacts: Pick<Artifacts, "get"> | undefined;
	waitUntil?: (promise: Promise<unknown>) => void;
	authority: () => Promise<CandidatePublicationScope>;
	readCandidate: (
		scope: CandidatePublicationScope,
	) => Promise<RepositoryCandidateState>;
	reserve: (
		scope: CandidatePublicationScope,
		record: RepositoryCandidatePublicationRecord,
	) => Promise<RepositoryCandidatePublicationRecord | null>;
	claim: (
		scope: CandidatePublicationScope,
		digest: string,
	) => Promise<RepositoryCandidatePublicationRecord | null>;
	observe: (
		preparation: RepositoryCandidatePreparation,
		observation: RepositoryCandidatePublicationObservation,
	) => Promise<unknown>;
	priorEffect: (
		preparation: RepositoryCandidatePreparation,
	) => Promise<"acknowledged" | "observed" | null>;
	build: typeof buildCandidateCommit;
	send: typeof sendCandidateCommit;
}

export async function within<T>(run: () => Promise<T>, at: number): Promise<T> {
	requireThat(Date.now() < at, "Candidate publication deadline elapsed");
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			run(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new RepositoryCandidateError(
								"Candidate publication deadline elapsed",
							),
						),
					Math.max(1, at - Date.now()),
				);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export async function verifiedRepository(
	artifacts: CandidatePublicationIO["artifacts"],
	r: WorkAttemptRepository,
	at: number,
) {
	requireThat(artifacts, "Cloudflare Artifacts binding is unavailable");
	const repo = await within(() => artifacts.get(r.repositoryName), at);
	try {
		const info = await within(() => repo.info(), at);
		const prefix = workAttemptRepositoryDescriptionPrefix(r);
		const description =
			r.mode === "fork"
				? `${prefix};source:${r.sourceRepositoryName};ref:${encodeURIComponent(r.sourceRef!)};base:${r.baseRevision}`
				: prefix;
		const url = new URL(info.remote);
		requireThat(
			info.id === r.repositoryId &&
				info.name === r.repositoryName &&
				info.description === description &&
				info.remote === r.remote &&
				info.defaultBranch === r.defaultBranch &&
				url.protocol === "https:" &&
				!url.username &&
				!url.password &&
				!url.search &&
				!url.hash &&
				/^[A-Za-z0-9_./-]+$/.test(info.defaultBranch) &&
				!info.defaultBranch
					.split("/")
					.some((v) => !v || v === "." || v === ".."),
			"Repository identity, remote or recorded branch changed",
		);
		return { repo, info };
	} catch (error) {
		repo[Symbol.dispose]();
		throw error;
	}
}
