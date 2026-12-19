import {
	RepositoryCandidatePreparationSchema,
	RepositoryCandidatePublicationFailureSchema,
	type RepositoryCandidatePublicationObservation,
} from "@tedix/api-contract/schemas/repository-candidate";
import {
	verifiedRepository,
	within,
	type CandidatePublicationIO,
} from "./work-repository-candidate-publication-io";
import {
	observeRepositoryCandidatePublication,
	persistObservation,
	reconcileRepositoryCandidatePublication,
} from "./work-repository-candidate-publication-observation";
import {
	assertLive,
	assertSelection,
	repositoryCandidatePreparationDigest,
	repositoryCandidatePublicationRecord,
	requireThat,
	validateRepositoryCandidatePreparation,
	validateSealedCandidate,
	type CandidatePublicationSelection,
} from "./work-repository-candidate-publication-validation";
import { liveRepositoryCandidateScope } from "./work-repository-draft";

export async function applyRepositoryCandidatePublication(
	io: CandidatePublicationIO,
	input: CandidatePublicationSelection,
) {
	const finalAt = Date.now() + 30_000,
		at = finalAt - 5_000,
		first = await within(io.authority, at),
		descriptor = assertLive(first);
	let record = repositoryCandidatePublicationRecord(first.attempt);
	if (record) {
		await validateRepositoryCandidatePreparation(record.preparation, first);
		assertSelection(record.preparation, input);
		if (record.attemptedAt)
			return reconcileRepositoryCandidatePublication(io, first, finalAt);
	}
	const state = await within(() => io.readCandidate(first), at);
	await validateSealedCandidate(state, descriptor, input);
	const repository = liveRepositoryCandidateScope(first.work, first.attempt);
	const { repo, info } = await verifiedRepository(io.artifacts, repository, at);
	let cleanup: RepositoryCandidatePublicationObservation["cleanup"] =
			"not_minted",
		tokenId: string | null = null,
		mintStarted = false;
	let pendingMint: Promise<ArtifactsCreateTokenResult> | null = null,
		disposeLater = false;
	try {
		const [head] = await within(
			() => repo.log({ ref: info.defaultBranch, limit: 1 }),
			at,
		);
		requireThat(
			head?.hash === descriptor.baseRevision,
			"Repository head changed; the sealed candidate is stale",
		);
		const base = await within(
			() => repo.readCommit(descriptor.baseRevision),
			at,
		);
		requireThat(
			base && base.hash === descriptor.baseRevision,
			"Candidate base commit is unavailable",
		);
		const timestamp = Math.floor(Date.now() / 1000),
			person = {
				name: "Tedix repository candidate",
				email: "repository-candidate@tedix.invalid",
				timestamp,
				timezoneOffset: 0,
			};
		const recipe = record?.preparation.recipe ?? {
			message: `Apply sealed candidate ${input.expectedContentDigest}\n\nWork-Item: ${descriptor.workItemId}\nWork-Attempt: ${descriptor.attemptId}`,
			author: person,
			committer: person,
		};
		const built = await within(
			() =>
				io.build({
					baseCommitOid: descriptor.baseRevision,
					baseTreeOid: base.treeHash,
					frozenFiles: state.snapshot.files,
					selectedEntries: descriptor.files,
					commitRecipe: recipe,
					readTree: (oid) => within(() => repo.readTree(oid), at),
					deadlineAt: at,
				}),
			at,
		);
		if (record) {
			requireThat(
				built.commitOid === record.preparation.commitRevision &&
					built.treeOid === record.preparation.treeRevision &&
					built.objectManifestDigest ===
						record.preparation.objectManifestDigest &&
					built.unchanged === record.preparation.unchanged,
				"Prepared candidate object changed during replay",
			);
		} else {
			const payload = {
				version: 1 as const,
				descriptor,
				position: input.expectedPosition,
				contentDigest: input.expectedContentDigest,
				repositoryBaseRevision: repository.baseRevision,
				targetRef: `refs/heads/${info.defaultBranch}`,
				remote: info.remote,
				recipe,
				treeRevision: built.treeOid,
				commitRevision: built.commitOid,
				objectManifestDigest: built.objectManifestDigest,
				unchanged: built.unchanged,
				preparedAt: new Date().toISOString(),
			};
			const preparation = RepositoryCandidatePreparationSchema.parse({
				...payload,
				preparationDigest: await repositoryCandidatePreparationDigest(payload),
			});
			const current = await within(io.authority, at);
			requireThat(
				JSON.stringify(assertLive(current)) === JSON.stringify(descriptor),
				"Candidate provenance changed before preparation",
			);
			record = await within(
				() => io.reserve(current, { preparation, attemptedAt: null }),
				at,
			);
			if (!record) {
				const winner = await within(io.authority, at);
				return reconcileRepositoryCandidatePublication(io, winner, finalAt);
			}
		}
		let effect: RepositoryCandidatePublicationObservation["effect"] =
			built.unchanged ? "unchanged" : "prepared";
		let stage: "authority" | "token" | "send" | "claim" = "authority";
		let failure: RepositoryCandidatePublicationObservation["failure"];
		if (!built.unchanged) {
			try {
				const current = await within(io.authority, at);
				assertLive(current);
				await validateRepositoryCandidatePreparation(
					record.preparation,
					current,
				);
				requireThat(
					io.waitUntil,
					"Publication requires a managed cleanup lifetime",
				);
				stage = "token";
				mintStarted = true;
				pendingMint = repo.createToken("write", 60).then((t) => {
					tokenId = t.id || t.plaintext || null;
					return t;
				});
				const token = await within(() => pendingMint!, at);
				requireThat(
					token.id &&
						token.scope === "write" &&
						token.plaintext &&
						Number.isFinite(Date.parse(token.expiresAt)) &&
						Date.parse(token.expiresAt) > Date.now() + 10_000 &&
						Date.parse(token.expiresAt) <= Date.now() + 65_000,
					"Artifacts did not issue the requested bounded write token",
				);
				stage = "send";
				const sent = await within(
					() =>
						io.send({
							remote: info.remote,
							targetRef: record!.preparation.targetRef,
							expectedOldOid: descriptor.baseRevision,
							commitOid: built.commitOid,
							pack: built.pack,
							authorization: `Bearer ${token.plaintext}`,
							deadlineAt: at,
							// Admission and Git CAS are separate: revocation after this check
							// cannot cancel a POST already dispatched to the provider.
							beforePost: async () => {
								stage = "claim";
								const renewed = await within(io.authority, at);
								assertLive(renewed);
								await validateRepositoryCandidatePreparation(
									record!.preparation,
									renewed,
								);
								const claimed = await within(
									() =>
										io.claim(renewed, record!.preparation.preparationDigest),
									at,
								);
								requireThat(
									claimed && claimed.attemptedAt,
									"Another request already claimed this publication or authority expired",
								);
								record = claimed;
							},
						}),
					at,
				);
				effect =
					sent.kind === "acknowledged" &&
					sent.ref === record.preparation.targetRef &&
					sent.oldOid === descriptor.baseRevision &&
					sent.newOid === built.commitOid
						? "acknowledged"
						: sent.kind === "rejected"
							? "rejected"
							: "unknown";
			} catch (error) {
				const parsed = RepositoryCandidatePublicationFailureSchema.safeParse({
					stage,
					reason:
						error instanceof Error &&
						error.name === "CandidateGitError" &&
						"reason" in error
							? error.reason
							: "publication_failed",
				});
				failure = parsed.success
					? parsed.data
					: { stage, reason: "publication_failed" };
				effect = record.attemptedAt ? "unknown" : "prepared";
			} finally {
				if (tokenId) {
					try {
						cleanup = (await within(
							() => repo.revokeToken(tokenId!),
							finalAt - 1_000,
						))
							? "revoked"
							: "failed";
					} catch {
						cleanup = "failed";
					}
				} else if (mintStarted) {
					cleanup = "failed";
					if (pendingMint) {
						disposeLater = true;
						// A late mint retains its capability until its own bounded revocation finishes.
						const lateCleanup = pendingMint
							.then(async (token) => {
								if (token.id || token.plaintext)
									await within(
										() => repo.revokeToken(token.id || token.plaintext),
										Date.now() + 5_000,
									);
							})
							.catch(() => undefined)
							.finally(() => repo[Symbol.dispose]());
						io.waitUntil!(lateCleanup);
					}
				}
			}
		}
		const prepared = record.preparation;
		let prior: "acknowledged" | "observed" | null = null;
		try {
			prior = await within(() => io.priorEffect(prepared), at);
		} catch {
			/* Preserve a known send result even when the evidence read is unavailable. */
		}
		const observation = await observeRepositoryCandidatePublication(
			repo,
			record.preparation,
			prior,
			effect,
			cleanup,
			at,
		);
		if (failure) observation.failure = failure;
		const evidenceRecorded = await persistObservation(
			io,
			record.preparation,
			observation,
			finalAt,
		);
		return { record, observation, evidenceRecorded };
	} finally {
		if (!disposeLater) repo[Symbol.dispose]();
	}
}
