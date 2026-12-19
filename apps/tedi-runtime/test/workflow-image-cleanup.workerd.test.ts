import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vite-plus/test";
import { RuntimeAdmissionDO } from "../src/runtime-admission-do";
import { WorkflowImageCleanup } from "../src/workflow-image-cleanup";
import {
	WORKFLOW_IMAGE_CLEANUP_PREFIX,
	type WorkflowImageCleanupInput,
	type WorkflowImageCleanupAuthority,
} from "../src/workflow-image-cleanup-authority";
import {
	describeWorkflowImages,
	persistWorkflowImages,
	type WorkflowImageBucket,
} from "../src/workflow-image-handoff";
import type { PiStorageFixture } from "./pi-runtime/storage-fixture";
const bindings = env as unknown as {
	PI_STORAGE: DurableObjectNamespace<PiStorageFixture>;
	TEDI_STORAGE: R2Bucket;
};
const image = {
	kind: "base64" as const,
	data: "aGk=",
	mediaType: "image/png",
	fileName: "image.png",
};
async function fixtureAdmission(
	storage: DurableObjectStorage,
	owner: {
		objectId: string;
		tediId: string;
		orgId: string;
	},
) {
	// This isolated fixture explicitly seeds its native stored tenant identity.
	storage.sql.exec(
		"CREATE TABLE IF NOT EXISTS cf_agents_state (id TEXT PRIMARY KEY,state TEXT)",
	);
	storage.sql.exec(
		"INSERT OR IGNORE INTO cf_agents_state VALUES ('cf_state_row_id',?)",
		JSON.stringify({ tediId: owner.tediId, orgId: owner.orgId }),
	);
	const admission = new RuntimeAdmissionDO(storage, owner);
	if (!admission.read())
		admission.gate.initialize({
			operationId: "explicit-fixture-baseline",
			state: "active",
			evidence: await admission.prepareEvidence("initialize"),
		});
	return admission;
}

function ports(admission: RuntimeAdmissionDO, tediId: string, orgId: string) {
	const original = async (
		authority: WorkflowImageCleanupAuthority,
		input: WorkflowImageCleanupInput,
	) => {
		const accepted = await admission.assertOriginalClaim({
			runId: authority.runId,
			sessionKey: input.sessionKey,
			principalId: input.tediId,
			input,
		});
		expect(accepted.generation).toBe(authority.generation);
		expect(accepted.requestHash).toBe(authority.requestHash);
	};
	return {
		owner: () => ({ tediId, orgId }),
		admitCleanup: async (input: WorkflowImageCleanupInput) => {
			// This native fixture explicitly accepts the immutable original upload first.
			await admission.beginAcceptedTurn({
				runId: input.runId,
				sessionKey: input.sessionKey,
				principalId: tediId,
				input: { kind: "image-upload", refs: input.refs },
				expectedGeneration: admission.read()!.generation,
			});
			await admission.assertAcceptedTurn({ runId: input.runId });
			const { accepted } = await admission.beginAcceptedTurn({
				runId: `workflow-image-cleanup:${input.runId}`,
				sessionKey: input.sessionKey,
				principalId: tediId,
				input,
				expectedGeneration: admission.read()!.generation,
			});
			return {
				runId: accepted.runId,
				generation: accepted.generation,
				requestHash: accepted.requestHash,
			};
		},
		assertCleanupOriginal: original,
		assertCleanupActive: async (
			authority: WorkflowImageCleanupAuthority,
			input: WorkflowImageCleanupInput,
		) => {
			await original(authority, input);
			const accepted = await admission.assertAcceptedTurn({
				runId: authority.runId,
				input,
			});
			return () => {
				admission.assertAcceptedTurnSync({
					runId: authority.runId,
					expected: accepted,
				});
			};
		},
		completeCleanup: async (
			authority: WorkflowImageCleanupAuthority,
			input: WorkflowImageCleanupInput,
			receipt: unknown,
		) => {
			await original(authority, input);
			const accepted = await admission.recordTerminalReceipt(authority.runId, {
				sourceId: `${authority.runId}:r2-final-page`,
				receipt,
			});
			const claim = {
				turnId: accepted.runId,
				generation: accepted.generation,
				requestHash: accepted.requestHash,
				submissionId: `${authority.runId}:r2-final-page`,
			};
			admission.gate.completeTurn({
				...claim,
				evidence: await admission.prepareEvidence("complete", claim),
			});
		},
	};
}

type CleanupOptions = Pick<
	ConstructorParameters<typeof WorkflowImageCleanup>[0],
	"nativeStatus" | "scheduleRetry"
>;

function fixture(options: CleanupOptions) {
	const tediId = crypto.randomUUID();
	const runId = crypto.randomUUID();
	const workflowInstanceId = crypto.randomUUID();
	const id = bindings.PI_STORAGE.idFromName(tediId);
	const r2 = bindings.TEDI_STORAGE;
	const bucket: WorkflowImageBucket = {
		get: r2.get.bind(r2),
		put: r2.put.bind(r2),
		list: r2.list.bind(r2),
		delete: r2.delete.bind(r2),
	};
	const orgId = "image-org";
	return {
		bucket,
		runId,
		terminal: { runId, workflowInstanceId, intent: "terminal" as const },
		withJournal: (
			use: (
				journal: WorkflowImageCleanup,
				admission: RuntimeAdmissionDO,
			) => Promise<void>,
		) =>
			runInDurableObject(
				bindings.PI_STORAGE.get(id),
				async (_instance, { storage }) => {
					const admission = await fixtureAdmission(storage, {
						objectId: id.toString(),
						tediId,
						orgId,
					});
					const journal = new WorkflowImageCleanup({
						storage,
						...ports(admission, tediId, orgId),
						bucket: () => bucket,
						canceled: async () => false,
						...options,
					});
					await use(journal, admission);
				},
			),
		upload: (journal: WorkflowImageCleanup) =>
			journal.withRun(runId, async () => {
				await journal.claim(
					runId,
					workflowInstanceId,
					await describeWorkflowImages(tediId, runId, [image]),
					"images",
				);
				await persistWorkflowImages(bucket, tediId, runId, [image], () =>
					journal.assertUploadReady(runId),
				);
			}),
		objects: async () =>
			(
				await r2.list({
					prefix: `__runtime/workflow-images/${tediId}/${runId}/`,
				})
			).objects,
	};
}

it("cleans up a partial upload after eviction before workflow dispatch", async () => {
	const f = fixture({
		nativeStatus: async () => {
			throw new Error("(instance.not_found)");
		},
	});
	const put = f.bucket.put;
	f.bucket.put = async (key, body, options) => {
		if (!key.endsWith("manifest.json"))
			throw new Error("simulated failure before payload write");
		return put(key, body, options);
	};
	await f.withJournal(async (journal) => {
		await expect(f.upload(journal)).rejects.toThrow("before payload write");
		expect(await f.objects()).toHaveLength(1);
	});
	await abortAllDurableObjects();
	await f.withJournal(async (journal) => {
		expect((await journal.redrive()).cleaned).toBe(1);
		expect(await f.objects()).toHaveLength(0);
	});
});

it("caps terminal retries and never reissues an unacknowledged delete", async () => {
	let status = "running";
	const retries: number[] = [];
	const f = fixture({
		nativeStatus: async () => status,
		scheduleRetry: async ({ attempt }) => {
			retries.push(attempt);
			throw new Error("scheduler unavailable");
		},
	});
	const deleteFromR2 = f.bucket.delete;
	f.bucket.delete = async () => {
		throw new Error("delete unavailable");
	};
	await f.withJournal(async (journal) => {
		await f.upload(journal);
		await journal.beforeDispatch(f.runId, f.terminal.workflowInstanceId);
		expect(await journal.terminal({ ...f.terminal, attempt: 9 })).toBe(
			"retained",
		);
		expect(await journal.terminal({ ...f.terminal, attempt: 10 })).toBe(
			"retained",
		);
		status = "complete";
		expect(await journal.terminal(f.terminal)).toBe("failed");
		expect(retries).toEqual([10]);
	});
	f.bucket.delete = deleteFromR2;
	await abortAllDurableObjects();
	await f.withJournal(async (journal) => {
		expect((await journal.redrive()).failed).toBe(1);
		expect(await f.objects()).toHaveLength(2);
	});
});

it("replays an acknowledged final receipt after quarantine and eviction without deleting again", async () => {
	const f = fixture({ nativeStatus: async () => "complete" });
	const deleteFromR2 = vi.fn(f.bucket.delete);
	await f.withJournal(async (journal, admission) => {
		f.bucket.delete = async (keys) => {
			await deleteFromR2(keys);
			admission.gate.quarantine({
				operationId: "revoke-after-actual-delete-ack",
				expectedGeneration: admission.read()!.generation,
				reason: "fixture-authority-revoked",
			});
		};
		await f.upload(journal);
		expect(await journal.attempt(f.runId)).toBe("cleaned");
	});
	f.bucket.delete = deleteFromR2;
	await abortAllDurableObjects();
	await f.withJournal(async (journal, admission) => {
		expect(admission.read()?.state).toBe("quarantined");
		expect(await journal.attempt(f.runId)).toBe("cleaned");
		expect(
			admission.gate.claim(`${WORKFLOW_IMAGE_CLEANUP_PREFIX}${f.runId}`)
				?.status,
		).toBe("completed");
		expect(deleteFromR2).toHaveBeenCalledTimes(1);
	});
});
