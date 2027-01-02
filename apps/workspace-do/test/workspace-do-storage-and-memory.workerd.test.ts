import { InternalEntrypoint } from "../src/index";
import {
	createExecutionContext,
	evictDurableObject,
	runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, test } from "vite-plus/test";
import { createOsGadgetExecution } from "@tedix/db/queries/os-workspaces/executions";
import {
	advanceGadgetStateEpoch,
	getGadgetStateRecord,
	listGadgetStateRecords,
	mutateGadgetStateRecord,
	openGadgetState,
	resetGadgetState,
	type GadgetStateMutation,
} from "../src/gadget-state";
import {
	checkGadgetExecutionReceiptPilot,
	gadgetExecutionReceiptPrefix,
} from "../src/gadget-execution-archive";
import { getWorkspaceOutputIndexCurrent } from "@tedix/db/queries/workspace-feed/read";
import { storeOutputBody } from "../src/data-port-outputs";
import {
	gadgetPilotBodyKeys,
	gadgetPilotKey,
	prepareGadgetPilot,
	readGadgetPilot,
	restoreGadgetPilot,
} from "../src/gadget-definition-pilot";
import type { WorkspaceEnv, WorkspaceScope } from "../src/env";
import type { WorkspaceDO } from "../src/do";
import type { WorkspaceRpc } from "../src/workspace-rpc";
import {
	scope,
	testEnv,
	insertRows,
	workspace,
	seedWorkspaceApprovalPreference,
	sendUserTurn,
	conversationEvents,
	decideAsSender,
	expectRpcFailure,
	expectFinished,
	fixtureSql,
	runScriptedTurn,
	runSettledTurn,
	outputHistory,
	firstOfType,
	readOutput,
	createOutputFixture,
	seedWorkspaceRows,
	newWorkspaceScope,
	privateTo,
	seedOutputs,
	seedCore,
	coreSql,
} from "./storage-fence-setup";
import {
	newWorkspace,
	proposedItem,
	documentTransferFixture,
} from "./workspace-do-suite";

beforeEach(seedCore);

test("moves existing files in one workspace storage write and skips missing IDs", async () => {
	const source = await newWorkspaceScope();
	const ws = workspace(source);
	await seedOutputs(ws, source);
	const result = await ws.outputQuery(source, {
		op: "setFolders",
		outputIds: ["out-doc", "missing-file", "out-sheet"],
		folderPath: "Reports/Weekly",
	});
	expect(result.moving).toEqual([]);
	expect(result.rows.map((row) => row.id).sort()).toEqual([
		"out-doc",
		"out-sheet",
	]);
	await evictDurableObject(ws);
	expect(await ws.outputQuery(source, { op: "folders" })).toEqual([
		"Reports/Weekly",
	]);
});

describe("document transfer primitive", () => {
	test("retries each step across eviction and keeps the destination readable before source removal", async () => {
		const { source, target, from, to, transfer, body } =
			await documentTransferFixture();
		await seedOutputs(to, target);
		const payload = await from.prepareDocumentTransfer(source, transfer);
		expect(
			await from.outputQuery(source, {
				op: "setFolders",
				outputIds: [transfer.outputId],
				folderPath: "Reports",
			}),
		).toEqual({ rows: [], moving: [transfer.outputId] });
		await evictDurableObject(from);
		expect(await from.prepareDocumentTransfer(source, transfer)).toEqual(
			payload,
		);
		await to.importDocumentTransfer(target, payload);
		const conflicting = structuredClone(payload);
		conflicting.batches[0]!.rows[0]!.title = "Tampered batch";
		await expect(() =>
			to.importDocumentTransfer(target, conflicting),
		).rejects.toThrow("conflicts with its receipt");
		await evictDurableObject(to);
		await to.importDocumentTransfer(target, payload);
		expect(await to.confirmDocumentTransfer(target, transfer)).toEqual(
			payload.snapshot,
		);
		await expect(() =>
			from.removeDocumentTransfer(source, transfer),
		).rejects.toThrow("index is not repointed");
		const { repointDocumentTransferIndex } =
			await import("@tedix/db/queries/workspace-feed/document-transfer");
		const core = coreSql.db;
		await repointDocumentTransferIndex(core, source.organizationId, payload);
		await repointDocumentTransferIndex(core, source.organizationId, payload);
		await from.prepareDocumentTransfer(source, transfer);
		await to.confirmDocumentTransfer(target, transfer);
		await evictDurableObject(from);
		await evictDurableObject(to);
		expect(await readOutput(from, source, transfer.outputId)).toBeDefined();
		expect(await readOutput(to, target, transfer.outputId)).toMatchObject({
			workspaceId: target.workspaceId,
			currentRevisionId: `${transfer.outputId}-2`,
		});
		expect(payload.snapshot.revisions).toHaveLength(2);
		for (const revision of payload.snapshot.revisions) {
			expect(
				await to.outputQuery(target, {
					op: "revision",
					revisionId: revision.id,
				}),
			).toMatchObject({ bodyR2Key: revision.bodyR2Key });
		}
		const remove = () =>
			to.outputQuery(target, { op: "delete", outputId: transfer.outputId });
		const rebody = () =>
			from.outputQuery(source, {
				op: "rebody",
				revisionId: `${transfer.outputId}-1`,
				previousSha256: body.contentSha256,
				bodyR2Key: "other-body",
				contentSha256: "a".repeat(64),
				contentBytes: 10,
			});
		for (const operation of [remove, rebody])
			await expectRpcFailure(operation, "transfer in progress");
		await from.removeDocumentTransfer(source, transfer);
		await from.removeDocumentTransfer(source, transfer);
		expect(await readOutput(from, source, transfer.outputId)).toBeUndefined();
		expect(await outputHistory(from, source, transfer.outputId)).toEqual([]);
		expect(await from.prepareDocumentTransfer(source, transfer)).toMatchObject({
			completed: true,
			batches: [],
		});
		await to.outputQuery(target, {
			op: "update",
			outputId: transfer.outputId,
			patch: { title: "After move" },
		});
		const back = {
			...transfer,
			transferId: crypto.randomUUID(),
			sourceWorkspaceId: target.workspaceId,
			targetWorkspaceId: source.workspaceId,
		};
		const returning = await to.prepareDocumentTransfer(target, back);
		await from.importDocumentTransfer(source, returning);
		await repointDocumentTransferIndex(core, source.organizationId, returning);
		await to.removeDocumentTransfer(target, back);
		// A delayed removal retry must not delete the document that has returned.
		await from.removeDocumentTransfer(source, transfer);
		expect(await readOutput(from, source, transfer.outputId)).toMatchObject({
			title: "After move",
		});
	});

	test("destination conflict rolls back imports and leaves source and index intact", async () => {
		const { source, target, from, to, transfer, body } =
			await documentTransferFixture();
		await seedOutputs(to, target);
		await createOutputFixture(to, target, {
			id: transfer.outputId,
			revisionId: "conflicting-revision",
			title: "Conflicting",
			kind: "document",
			body,
		});
		const before = await fixtureSql(
			"SELECT * FROM workspace_output_index WHERE output_id = ?",
			transfer.outputId,
		).all();
		const payload = await from.prepareDocumentTransfer(source, transfer);
		await expect(() =>
			to.importDocumentTransfer(target, payload),
		).rejects.toThrow();
		await expect(() =>
			to.confirmDocumentTransfer(target, transfer),
		).rejects.toThrow("not confirmed");
		await expect(() =>
			from.removeDocumentTransfer(source, transfer),
		).rejects.toThrow("not confirmed");
		expect(await readOutput(from, source, transfer.outputId)).toBeDefined();
		expect(
			(
				await fixtureSql(
					"SELECT * FROM workspace_output_index WHERE output_id = ?",
					transfer.outputId,
				).all()
			).results,
		).toEqual(before.results);
	});
});

test("copies execution output idempotently and rejects another workspace", async () => {
	const ws = workspace();
	const executionId = crypto.randomUUID();
	const output = '{"result":"résumé"}';
	const first = await ws.copyGadgetExecutionOutput(scope, executionId, output);
	const prefix = `workspace-gadget-execution-outputs/v1/${scope.organizationId}/${scope.workspaceId}/${executionId}/`;
	expect(first).toMatchObject({
		executionId,
		bytes: new TextEncoder().encode(output).byteLength,
	});
	await runInDurableObject(ws, (_instance, state) => {
		state.storage.kv.delete(
			`gadget-execution-output:${executionId}:${first.sha256}`,
		);
	});
	await evictDurableObject(ws);
	expect(
		await ws.readGadgetExecutionOutput(scope, executionId, first.sha256),
	).toBe(output);
	await runInDurableObject(ws, async (instance) => {
		await expect(() =>
			(instance as WorkspaceDO).readGadgetExecutionOutput(
				scope,
				executionId,
				"a".repeat(64),
			),
		).rejects.toThrow("not found");
	});
	expect(
		await ws.copyGadgetExecutionOutput(scope, executionId, output),
	).toEqual(first);
	const listed = await testEnv.R2_BUCKET.list({ prefix });
	expect(listed.objects.map(({ key }) => key)).toEqual([
		`${prefix}${first.sha256}.json`,
	]);
	await expect(() =>
		ws.copyGadgetExecutionOutput(
			{ ...scope, workspaceId: crypto.randomUUID() },
			executionId,
			output,
		),
	).rejects.toThrow();
});

test("copies only the settled receipt and checks its shared page position after eviction", async () => {
	const db = coreSql.db;
	const ws = workspace();
	const executionId = crypto.randomUUID();
	const gadgetId = crypto.randomUUID();
	const { sha256 } = await ws.copyGadgetExecutionOutput(
		scope,
		executionId,
		'{"result":1}',
	);
	const fixture = {
		...scope,
		gadgetId,
		createdByKind: "external_agent",
		createdById: "fixture",
		runtimeEnvironment: "test",
		grantedCapabilities: '["app.call"]',
		policyDecision: '{"allowed":true,"reasons":[]}',
	} as const;
	const activeId = crypto.randomUUID();
	await createOsGadgetExecution(db, {
		...fixture,
		id: activeId,
		status: "running",
		createdAt: "2026-11-07T10:00:02Z",
	});
	await createOsGadgetExecution(db, {
		...fixture,
		id: executionId,
		status: "completed",
		createdAt: "2026-11-07T10:00:01Z",
		completedAt: "2026-11-07T10:00:02Z",
		workspaceOutputSha256: sha256,
	});
	await createOsGadgetExecution(db, {
		...fixture,
		id: crypto.randomUUID(),
		status: "failed",
		createdAt: "2026-11-07T10:00:00Z",
	});
	const input = {
		bucket: testEnv.R2_BUCKET,
		scope,
		gadgetId,
		executionId,
		environment: "test",
	};
	const proof = await runInDurableObject(ws, async (_instance, { storage }) => {
		const copy = { ...input, db: coreSql.db, storage, phase: "copy" } as const;
		await expect(
			checkGadgetExecutionReceiptPilot({
				...copy,
				scope: { ...scope, workspaceId: crypto.randomUUID() },
			}),
		).rejects.toThrow("outside the settled receipt pilot");
		await expect(
			checkGadgetExecutionReceiptPilot({ ...copy, executionId: activeId }),
		).rejects.toThrow("outside the settled receipt pilot");
		return checkGadgetExecutionReceiptPilot(copy);
	});
	expect(proof).toMatchObject({
		executionId,
		pagePosition: 2,
		outputSha256: sha256,
	});
	await evictDurableObject(ws);
	await runInDurableObject(ws, async (_instance, { storage }) => {
		const verify = {
			...input,
			db: coreSql.db,
			storage,
			phase: "verify",
		} as const;
		expect(await checkGadgetExecutionReceiptPilot(verify)).toEqual(proof);
		expect(
			Array.from(
				storage.kv.list({ prefix: gadgetExecutionReceiptPrefix }),
				([key]) => key,
			),
		).toEqual([`${gadgetExecutionReceiptPrefix}${executionId}`]);
		storage.kv.delete(`${gadgetExecutionReceiptPrefix}${executionId}`);
		await expect(checkGadgetExecutionReceiptPilot(verify)).rejects.toThrow(
			"did not match",
		);
	});
});

test("gadget state: one concurrent update wins, old epochs fail, upgrade keeps and reset clears", async () => {
	const ws = workspace();
	const gadgetId = crypto.randomUUID();
	const put = (
		epoch: number,
		key: string,
		expectedRevision: number,
		idempotencyKey: string,
		value: string | null = idempotencyKey,
	): GadgetStateMutation => ({
		key,
		epoch,
		expectedRevision,
		idempotencyKey,
		digest: `${key}:${expectedRevision}:${value}`,
		value,
		deleted: value === null,
		accessEnvelope: "{}",
		executionId: "execution",
		now: "2026-01-01T00:00:00.000Z",
	});
	await runInDurableObject(ws, async (_instance, { storage }) => {
		expect(() =>
			mutateGadgetStateRecord(storage, scope, gadgetId, put(1, "a", 0, "x")),
		).toThrow("not open");
		openGadgetState(storage, scope, gadgetId, 1);
		const a = mutateGadgetStateRecord(
			storage,
			scope,
			gadgetId,
			put(1, "a", 0, "a1"),
		);
		const mutate = (mutation: GadgetStateMutation) =>
			mutateGadgetStateRecord(storage, scope, gadgetId, mutation);
		expect([a.outcome, mutate(put(1, "a", 0, "a2")).outcome]).toEqual([
			"applied",
			"conflict",
		]);
		expect(mutate(put(1, "a", 0, "a1"))).toMatchObject({
			outcome: "applied",
			replayed: true,
		});
		expect(getGadgetStateRecord(storage, scope, gadgetId, "a")).toMatchObject({
			revision: 1,
			value: "a1",
		});
		expect(
			getGadgetStateRecord(
				storage,
				{ ...scope, workspaceId: "foreign" },
				gadgetId,
				"a",
			),
		).toBeUndefined();
		// A tombstone keeps its revision, so a writer cannot restart the key at zero.
		mutate(put(1, "a", 1, "gone", null));
		expect(mutate(put(1, "a", 0, "again")).outcome).toBe("conflict");
		expect(getGadgetStateRecord(storage, scope, gadgetId, "a")).toMatchObject({
			revision: 2,
			deleted: true,
		});
		mutate(put(1, "b/1", 0, "b1"));
		mutate(put(1, "b/2", 0, "b2"));
		expect(
			listGadgetStateRecords(storage, scope, gadgetId, {
				prefix: "b/",
				after: "b/1",
				limit: 5,
			}).map((row) => row.key),
		).toEqual(["b/2"]);
		expect(() => mutate(put(1, "a", 0, "a1", "different"))).toThrow(
			"different mutation",
		);

		advanceGadgetStateEpoch(storage, scope, gadgetId, 2);
		expect(() => mutate(put(1, "b/1", 1, "old"))).toThrow("stale");
		expect(
			getGadgetStateRecord(storage, scope, gadgetId, "b/1")?.revision,
		).toBe(1);
		expect(mutate(put(2, "b/1", 1, "new")).record?.revision).toBe(2);
		expect(() => advanceGadgetStateEpoch(storage, scope, gadgetId, 2)).toThrow(
			"advance",
		);
	});
	await evictDurableObject(ws);
	await runInDurableObject(ws, async (_instance, { storage }) => {
		const mutate = (input: GadgetStateMutation) =>
			mutateGadgetStateRecord(storage, scope, gadgetId, input);
		expect(getGadgetStateRecord(storage, scope, gadgetId, "b/1")).toMatchObject(
			{ revision: 2, value: "new" },
		);
		expect(() => mutate(put(1, "b/1", 2, "late"))).toThrow("stale");
		resetGadgetState(storage, scope, gadgetId, 3);
		expect(
			listGadgetStateRecords(storage, scope, gadgetId, { limit: 10 }),
		).toEqual([]);
		expect(() => mutate(put(2, "b/1", 0, "old"))).toThrow("stale");
		expect(mutate(put(3, "b/1", 0, "a1")).outcome).toBe("applied");
	});
});

test("workspace recovery cannot target a normal workspace object", async () => {
	const ws = workspace();
	await runInDurableObject(ws, async (instance) => {
		await expect(() =>
			(instance as WorkspaceDO).rehearseStorageRecovery(
				scope,
				"prepare",
				crypto.randomUUID(),
				crypto.randomUUID(),
			),
		).rejects.toThrow("reserved fixture");
	});
});

test("recovers gadget code from retained source for both current and pinned revisions", async () => {
	const ws = workspace();
	await runInDurableObject(ws, async (_instance, { storage }) => {
		const db = coreSql.db;
		const bucket = testEnv.R2_BUCKET;
		const app = await prepareGadgetPilot(db, storage, bucket, scope, "agent");
		const id = app.definition.id;
		const pinned = app.revisions[1]!.revision.id;
		const latest = await readGadgetPilot(storage, bucket, scope, id);
		const previous = await readGadgetPilot(storage, bucket, scope, id, pinned);
		expect(latest?.revision.revision).toBe(2);
		expect(previous?.revision.revision).toBe(1);
		expect(previous?.code.files).not.toBe(latest?.code.files);
		await expect(
			readGadgetPilot(
				storage,
				bucket,
				{ ...scope, workspaceId: crypto.randomUUID() },
				id,
				pinned,
			),
		).resolves.toBeUndefined();
		await bucket.delete(gadgetPilotBodyKeys(scope, app));
		await expect(
			readGadgetPilot(storage, bucket, scope, id, pinned),
		).rejects.toThrow("code body is missing");
		await storage.delete(gadgetPilotKey);
		await expect(
			restoreGadgetPilot(db, storage, bucket, scope, id),
		).rejects.toThrow("metadata did not restore");
		await storage.put(gadgetPilotKey, app);
		await restoreGadgetPilot(db, storage, bucket, scope, id);
		expect(await readGadgetPilot(storage, bucket, scope, id)).toEqual(latest);
		expect(await readGadgetPilot(storage, bucket, scope, id, pinned)).toEqual(
			previous,
		);
	});
});

test("keeps a document placement plan through eviction and a changed candidate list", async () => {
	const empty = await newWorkspaceScope();
	const ws = workspace(empty);
	await ws.outputQuery(empty, { op: "initialize" });
	const documents = [
		{
			transferId: "save:doc",
			outputId: "doc",
			sourceWorkspaceId: scope.workspaceId,
			targetWorkspaceId: empty.workspaceId,
		},
	];
	expect(
		await ws.outputQuery(empty, {
			op: "placementPlan",
			planId: "save",
			documents,
		}),
	).toEqual(documents);
	await evictDurableObject(ws);
	expect(
		await ws.outputQuery(empty, {
			op: "placementPlan",
			planId: "save",
			documents: [],
		}),
	).toEqual(documents);
	const next = {
		...documents[0]!,
		outputId: "second",
		transferId: "save:second",
	};
	expect(
		await ws.outputQuery(empty, {
			op: "placementPlan",
			planId: "save",
			documents: [
				{ ...documents[0]!, sourceWorkspaceId: "changed-candidate" },
				next,
			],
		}),
	).toEqual([...documents, next]);
});

test("requires EU placement and routes initialization through that namespace", async () => {
	const calls: string[] = [];
	const runtimeEnv = {
		DO_JURISDICTION: "eu",
		WORKSPACE: {
			jurisdiction(value: string) {
				calls.push(value);
				return {
					getByName(name: string) {
						calls.push(name);
						return {
							async outputQuery(bound: WorkspaceScope, query: { op: string }) {
								expect(bound).toEqual(scope);
								expect(query.op).toBe("initialize");
								return "object";
							},
						};
					},
				};
			},
		},
	} as unknown as WorkspaceEnv;
	const service = new InternalEntrypoint(createExecutionContext(), runtimeEnv);
	expect(await service.outputQuery(scope, { op: "initialize" })).toBe("object");
	expect(calls).toEqual(["eu", `${scope.organizationId}:${scope.workspaceId}`]);
	const unconfigured = new InternalEntrypoint(createExecutionContext(), {
		...runtimeEnv,
		DO_JURISDICTION: "",
	});
	expect(() => unconfigured.outputQuery(scope, { op: "initialize" })).toThrow(
		"requires EU jurisdiction",
	);
	expect(calls).toHaveLength(2);
	const local = new InternalEntrypoint(createExecutionContext(), {
		...runtimeEnv,
		DO_JURISDICTION: "",
		ENVIRONMENT: "development",
		WORKSPACE: {
			getByName: () => ({ outputQuery: async () => "object" }),
		},
	} as unknown as WorkspaceEnv);
	expect(await local.outputQuery(scope, { op: "initialize" })).toBe("object");
});

test("first creation requires a directory row, initializes the store and survives eviction", async () => {
	const fresh = { ...scope, workspaceId: crypto.randomUUID() };
	const ws = workspace(fresh);
	const outputId = crypto.randomUUID(),
		revisionId = crypto.randomUUID();
	const body = await storeOutputBody(
		testEnv.R2_BUCKET,
		fresh.organizationId,
		'{"kind":"document","blocks":[]}',
	);
	const create = {
		op: "create",
		output: {
			id: outputId,
			organizationId: fresh.organizationId,
			workspaceId: fresh.workspaceId,
			kind: "document",
			title: "First",
			currentRevisionId: revisionId,
			createdByKind: "user",
			createdById: "u1",
		},
		revision: {
			id: revisionId,
			organizationId: fresh.organizationId,
			outputId,
			revision: 1,
			content: "",
			...body,
			createdByKind: "user",
			createdById: "u1",
		},
	} as const;
	await expect(() => ws.outputQuery(fresh, create)).rejects.toThrow(
		"Workspace directory is missing",
	);
	await seedWorkspaceRows([fresh]);
	// A projection without a source or a prior index must let creation retry.
	await ws.refreshOutputProjection(fresh, outputId);
	await ws.outputQuery(fresh, create);
	await evictDurableObject(ws);
	expect((await readOutput(ws, fresh, outputId))?.id).toBe(outputId);
	await ws.refreshOutputProjection(fresh, outputId);
	expect(
		await getWorkspaceOutputIndexCurrent(coreSql.db, {
			organizationId: fresh.organizationId,
			outputId,
		}),
	).toMatchObject({
		workspaceId: fresh.workspaceId,
		revisionId,
		title: "First",
	});
});

test("purge rolls back on failure, then fences late writes across eviction", async () => {
	const own = await newWorkspaceScope();
	const ws = workspace(own);
	const runtime = (instance: unknown) => instance as WorkspaceRpc;
	const sql = (statement: string) =>
		runInDurableObject(ws, (_instance, state) => {
			state.storage.sql.exec(statement);
		});
	await insertRows(ws, {
		table: "os_workspaces",
		rows: [
			{
				id: own.workspaceId,
				organization_id: own.organizationId,
				name: "Purge",
				status: "archived",
				visibility: "private",
				owner_user_id: "u1",
				created_by_kind: "user",
				created_by_id: "u1",
				created_at: "2026-11-13T00:00:00Z",
				updated_at: "2026-11-13T00:00:00Z",
			},
		],
	});
	await seedOutputs(ws, own);
	const create = (id: string) =>
		({
			op: "resources",
			query: {
				operation: "create",
				params: {
					...own,
					id,
					providerId: "example",
					providerResourceId: id,
					connectionScope: "tenant",
					resourceType: "document",
					name: id,
					createdByKind: "user",
					createdById: "u1",
				},
			},
		}) as const;
	await ws.outputQuery(own, create("purge-resource"));
	await sql(
		"CREATE TRIGGER fail_resource_delete BEFORE DELETE ON os_workspace_resources BEGIN SELECT RAISE(ABORT, 'purge blocked'); END",
	);
	await runInDurableObject(ws, async (instance) => {
		await expect(
			runtime(instance).outputQuery(own, { op: "purge" }),
		).rejects.toThrow('delete from "os_workspace_resources"');
	});
	const list = () => ws.outputQuery(own, { op: "list" });
	const history = () => outputHistory(ws, own, "out-doc");
	expect(await list()).toHaveLength(2);
	expect(await history()).toHaveLength(1);
	await sql("DROP TRIGGER fail_resource_delete");
	await runInDurableObject(ws, async (instance) => {
		const store = runtime(instance);
		await Promise.all([
			expect(store.outputQuery(own, { op: "purge" })).resolves.toEqual(
				expect.arrayContaining(["out-doc", "out-sheet"]),
			),
			expect(store.outputQuery(own, create("late-resource"))).rejects.toThrow(
				"permanently purged",
			),
		]);
	});
	expect(await history()).toEqual([]);
	expect(
		await ws.outputQuery(own, {
			op: "resources",
			query: {
				operation: "get",
				params: { ...own, resourceId: "purge-resource" },
			},
		}),
	).toBeUndefined();
	await evictDurableObject(ws);
	await runInDurableObject(ws, async (instance) => {
		await expect(
			runtime(instance).outputQuery(own, {
				op: "update",
				outputId: "out-doc",
				patch: { title: "Late edit" },
			}),
		).rejects.toThrow("permanently purged");
	});
	const purgedIds = await ws.outputQuery(own, { op: "purge" });
	expect(purgedIds.sort()).toEqual(["out-doc", "out-sheet"]);
	expect(await list()).toEqual([]);
});

test("private workspace memory honors modes, scope, expiry and reversible history in actual recall", async () => {
	const own = await newWorkspaceScope();
	const other = await newWorkspaceScope();
	await privateTo(own, "u1");
	await privateTo(other, "u1");
	const ws = workspace(own);
	const brief = () => ws.readBrief(own, "u1");
	let commandChat = "";
	let commandTurn = "";
	const command = async (text: string) => {
		const { turnId, conversationId } = await sendUserTurn(ws, own, text);
		commandChat = conversationId;
		commandTurn = turnId;
		const result = await ws.awaitTurn(own, turnId, 20_000);
		expect(result.status).toBe("finished");
		return result.text;
	};
	const receipt = async () =>
		(await conversationEvents(ws, own, commandChat)).find(
			(event) =>
				event.type === "assistant.done" && event.turnId === commandTurn,
		);
	const recalled = async (target = own) => {
		const object = workspace(target);
		await runSettledTurn(
			object,
			target,
			"What format do we use for release notes?",
			[{ text: "There is a workspace preference." }],
		);
		return (await object.readSystemPrompts(target)).at(-1);
	};

	expect(await brief()).toMatchObject({
		memoryMode: "manual",
		canManageMemory: true,
	});
	expect(await ws.setMemoryMode(own, "someone-else", "automatic")).toBeNull();
	await command(
		"Remember for this workspace: glossary: Use plain language in product copy.",
	);
	const glossaryChat = commandChat;
	const pending = (await brief()).pending[0]!;
	expect(await receipt()).toMatchObject({
		memoryReceipt: { status: "pending" },
	});
	expect(pending.value).toEqual({
		lesson: "glossary: Use plain language in product copy.",
	});
	await command(
		"Remember for this workspace: glossary: Use plain language in product copy.",
	);
	expect((await brief()).pendingCount).toBe(1);
	expect(await recalled()).not.toContain("Use plain language in product copy.");

	// Approval mode governs tools separately from explicit owner memory decisions.
	await seedWorkspaceApprovalPreference(ws, "read_only");
	expect(await ws.setMemoryMode(own, "u1", "automatic")).toEqual({
		mode: "automatic",
	});
	const lesson = "Use bullet lists for release notes.";
	expect(
		await command(`Remember for this workspace: release notes: ${lesson}`),
	).toContain("Saved to workspace memory.");
	const first = (await brief()).memoryLessons[0]!;
	expect(first).toMatchObject({ lesson, active: true, author: "u1" });
	expect(await receipt()).toMatchObject({
		memoryReceipt: {
			status: "saved",
			sourceId: first.sourceId,
			revisionId: first.revisionId,
		},
	});
	const crossChat = await recalled();
	expect(crossChat).toContain(lesson);
	expect(crossChat).toContain(
		`[Source chat](/workspace/${own.workspaceId}?pane=chat&conversation=${commandChat})`,
	);
	for (const detail of [first.revisionId, first.reason, first.writtenAt])
		expect(crossChat).toContain(detail);
	expect(await recalled(other)).not.toContain(lesson);
	expect(await workspace(other).readBrief(other, "u1")).toMatchObject({
		memoryMode: "manual",
		memoryDigest: [],
	});

	await command(`Remember for this workspace: change logs: ${lesson}`);
	await command(
		"Remember for this workspace: release-notes: Use prose for release notes.",
	);
	await command(
		"Remember for this workspace: private details: The API key is the team credential.",
	);
	await command("Remember for this workspace: formatting: Use prose today.");
	expect((await brief()).memoryDigest).toHaveLength(1);
	expect(
		await command(`Undo workspace memory ${first.revisionId} from 2001-01-01`),
	).toContain("No workspace memory revision matched");
	expect(await receipt()).toMatchObject({
		memoryReceipt: { status: "no_change" },
	});
	expect(
		await command(
			`Show workspace memory ${first.revisionId} from ${first.sourceId}`,
		),
	).toContain(lesson);

	await command(
		`Undo workspace memory ${first.revisionId} from ${first.sourceId}`,
	);
	expect(await receipt()).toMatchObject({
		memoryReceipt: { status: "retired", sourceId: commandTurn },
	});
	expect(await recalled()).not.toContain(lesson);
	expect((await brief()).memoryDigest).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				lesson: null,
				reason: "Undone by the workspace owner.",
			}),
		]),
	);
	const retired = (await brief()).memoryLessons[0]!;
	await command(
		`Restore workspace memory ${retired.revisionId} from ${retired.writtenAt.slice(0, 10)}`,
	);
	expect(await recalled()).toContain(lesson);
	const restored = (await brief()).memoryLessons[0]!;
	await command(
		`Correct workspace memory ${restored.revisionId} from ${restored.sourceId}: Use numbered lists for release notes.`,
	);
	expect(await recalled()).toContain("Use numbered lists for release notes.");
	expect(await recalled()).not.toContain(lesson);

	// Advance this revision to its expiry boundary without advancing the Worker clock.
	const corrected = (await brief()).memoryLessons[0]!;
	expect(await receipt()).toMatchObject({
		memoryReceipt: {
			status: "saved",
			sourceId: corrected.sourceId,
			revisionId: corrected.revisionId,
		},
	});
	await runInDurableObject(ws, (_instance, state) => {
		state.storage.sql.exec(
			"UPDATE workspace_memory_revisions SET record = json_set(record, '$.value.expiresAt', ?) WHERE revision_id = ?",
			new Date(Date.now() - 1_000).toISOString(),
			corrected.revisionId,
		);
	});
	expect(await recalled()).not.toContain(
		"Use numbered lists for release notes.",
	);
	expect((await brief()).memoryDigest).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				reason: expect.stringMatching(/^Expired after \d+ days\.$/),
				active: false,
			}),
		]),
	);

	await ws.setMemoryMode(own, "u1", "off");
	expect(
		await command(
			"Remember for this workspace: diagrams: Use labelled diagrams.",
		),
	).toContain("learning is off");
	await command(
		`Restore workspace memory ${corrected.revisionId} from ${corrected.sourceId}`,
	);
	expect(await recalled()).toContain("Use numbered lists for release notes.");
	expect((await brief()).pending[0]?.revisionId).toBe(pending.revisionId);
	expect(
		await ws.reviewBriefMemory(own, pending.revisionId, "approve", "u1"),
	).toEqual({ reviewed: true });
	expect(await recalled()).toContain("Use plain language in product copy.");
	const reviewed = (await brief()).memoryLessons.find(
		(item) => item.revisionId === pending.revisionId,
	)!;
	expect(reviewed).toMatchObject({ active: true, topic: "glossary" });
	expect(
		await command(`Show workspace memory from ${reviewed.sourceId}`),
	).toContain(pending.revisionId);
	await command(
		`Undo workspace memory ${pending.revisionId} from ${reviewed.sourceId}`,
	);
	expect(await recalled()).not.toContain("Use plain language in product copy.");
	expect(await brief()).toMatchObject({
		activeLessonCount: 1,
		approvedKeys: 1,
	});
	const retiredManual = (await brief()).memoryLessons.find(
		(item) => item.topic === "glossary",
	)!;
	expect(
		await command(
			`Undo workspace memory ${pending.revisionId} from ${reviewed.sourceId}`,
		),
	).toContain("revision has changed");
	await command(
		`Restore workspace memory ${retiredManual.revisionId} from ${retiredManual.sourceId}`,
	);
	expect(await recalled()).toContain("Use plain language in product copy.");

	await fixtureSql(
		"UPDATE os_workspaces SET visibility = 'org' WHERE id = ?",
		own.workspaceId,
	).run();
	expect(await brief()).toMatchObject({
		canManageMemory: false,
		memoryDigest: [],
		memoryLessons: [],
	});
	const shared = await recalled();
	expect(shared).not.toContain("Use numbered lists for release notes.");
	expect(shared).not.toContain("Use plain language in product copy.");
	expect(await ws.setMemoryMode(own, "u1", "automatic")).toBeNull();
	await privateTo(own, "u1");
	await runInDurableObject(ws, (instance: WorkspaceDO) =>
		instance.deleteConversation(own, glossaryChat),
	);
	const afterDeletion = await recalled();
	expect(afterDeletion).not.toContain("Use plain language in product copy.");
	expect(afterDeletion).toContain("Use numbered lists for release notes.");
});

test("automatic workspace lessons require a supported sentence from a successful Work attempt", async () => {
	const { own, ws } = await newWorkspace("private");
	await ws.setMemoryMode(own, "u1", "automatic");
	const started = await runSettledTurn(
		ws,
		own,
		"Research the release checklist.",
		[{ text: "Reviewing the checklist." }],
	);
	const workItemId = crypto.randomUUID();
	await proposedItem(workItemId, "proj1", "Research release checklist").run();
	const lesson = "Check screenshots at narrow widths.";
	const report = async (
		attemptNumber: number,
		outcome: "succeeded" | "landed_unverified",
		proposal: string,
	) => {
		const attemptId = crypto.randomUUID();
		const now = new Date().toISOString();
		await fixtureSql(
			"INSERT INTO work_attempts (executor_session_id, external_session_key, id, work_item_id, org_id, executor_type, executor_id, runtime_state, outcome, attempt_number, started_at, heartbeat_at, expires_at, finished_at, metadata, summary) VALUES ('session', 'codex:fixture', ?, ?, ?, 'external_agent', 'codex', 'finished', ?, ?, ?6, ?6, ?6, ?6, '{}', ?7)",
			attemptId,
			workItemId,
			own.organizationId,
			outcome,
			attemptNumber,
			now,
			lesson,
		).run();
		await ws.scriptModel(own, [
			{
				text: `Finished the research.\n\nSuggested lesson: screenshots: ${proposal}`,
			},
		]);
		const sent = await ws.reportAgentRun(own, {
			kind: "ended",
			outcome,
			conversationId: started.conversationId,
			sourceTurnId: started.turnId,
			workItemId,
			attemptId,
			title: "Research release checklist",
			result: lesson,
			commits: [],
			unverified: null,
		});
		expect(sent).not.toBeNull();
		await expectFinished(ws, own, sent!.turnId);
		return attemptId;
	};
	await report(1, "landed_unverified", lesson);
	await report(2, "succeeded", "Check screenshots at desktop widths.");
	expect((await ws.readBrief(own, "u1")).memoryDigest).toEqual([]);
	const attemptId = await report(3, "succeeded", lesson);
	expect(await ws.readBrief(own, "u1")).toMatchObject({
		pendingCount: 0,
		memoryDigest: [
			{
				sourceId: attemptId,
				lesson,
				active: true,
				reason: expect.stringContaining(workItemId),
			},
		],
	});
	await runSettledTurn(ws, own, "What do I check about screenshots?", [
		{ text: "Check the workspace guidance." },
	]);
	expect((await ws.readSystemPrompts(own)).at(-1)).toContain(lesson);

	// The organization's policy changes the next report without a deploy.
	const orgPolicy = async (revision: number, overrides: object) =>
		fixtureSql(
			"INSERT INTO memory_policy_revisions (id, organization_id, scope_kind, scope_id, revision, overrides, created_by, created_at) VALUES (?, ?, 'organization', ?, ?, ?, 'admin', ?)",
			crypto.randomUUID(),
			own.organizationId,
			own.organizationId,
			revision,
			JSON.stringify(overrides),
			new Date().toISOString(),
		).run();
	const lastReportPrompt = async () =>
		(await ws.readModelCalls(own)).at(-1)!.join("\n");
	await orgPolicy(1, {
		reviewRunReports: true,
		maxLessonChars: 120,
		extractionGuidance: "Prefer lessons about checklists.",
	});
	await report(4, "succeeded", "Check captions at narrow widths.");
	expect(await lastReportPrompt()).toContain(
		"Keep the lesson between 8 and 120 characters.",
	);
	expect(await lastReportPrompt()).toContain(
		"Prefer lessons about checklists.",
	);
	const reviewed = await ws.readBrief(own, "u1");
	expect(reviewed.memoryDigest).toHaveLength(1);
	expect(reviewed.pending.map((entry) => entry.value)).toEqual([
		{
			lesson: "screenshots: Check captions at narrow widths.",
			workItemId,
		},
	]);
	await orgPolicy(2, { learnFromRunReports: false });
	await report(5, "succeeded", "Check icons at narrow widths.");
	expect(await lastReportPrompt()).toContain("Do not suggest a lesson");
	expect(await lastReportPrompt()).not.toContain("Suggested lesson:");
	expect((await ws.readBrief(own, "u1")).pendingCount).toBe(1);
});

test("memory policy layers change saving, limits, recall and review at once and keep stored notes", async () => {
	const { own, ws } = await newWorkspace("private");
	const brief = () => ws.readBrief(own, "u1");
	const command = async (text: string) => {
		const { turnId } = await sendUserTurn(ws, own, text);
		const result = await ws.awaitTurn(own, turnId, 20_000);
		expect(result.status).toBe("finished");
		return result.text;
	};
	const recalled = async () => {
		await runSettledTurn(ws, own, "How do we write product copy?", [
			{ text: "There is a workspace preference." },
		]);
		return (await ws.readSystemPrompts(own)).at(-1);
	};
	const revisions = { organization: 0, workspace: 0 };
	const setPolicy = (
		layer: keyof typeof revisions,
		overrides: Record<string, unknown>,
	) =>
		fixtureSql(
			"INSERT INTO memory_policy_revisions (id, organization_id, scope_kind, scope_id, revision, overrides, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 'u1', ?)",
			crypto.randomUUID(),
			own.organizationId,
			layer,
			layer === "organization" ? own.organizationId : own.workspaceId,
			++revisions[layer],
			JSON.stringify(overrides),
			new Date().toISOString(),
		).run();
	await ws.setMemoryMode(own, "u1", "automatic");
	await setPolicy("organization", {
		retentionDays: 10,
		activeNoteLimit: 1,
		digestDays: 2,
		extraExclusions: ["invoice"],
	});
	const lesson = "Use plain words in product copy.";
	expect(
		await command(`Remember for this workspace: copy: ${lesson}`),
	).toContain("Saved to workspace memory.");
	const saved = await brief();
	expect(saved).toMatchObject({
		memoryPolicy: { retentionDays: 10, activeNoteLimit: 1, digestDays: 2 },
		activeLessonCount: 1,
	});
	const lifetime =
		(Date.parse(saved.memoryLessons[0]!.expiresAt) - Date.now()) / 86_400_000;
	expect(lifetime).toBeGreaterThan(9.9);
	expect(lifetime).toBeLessThan(10.1);
	expect(
		await command(
			"Remember for this workspace: tables: Use short table headers.",
		),
	).toContain("limit of 1 lessons");

	await setPolicy("organization", {
		activeNoteLimit: 5,
		extraExclusions: ["invoice"],
	});
	expect(
		await command(
			"Remember for this workspace: billing: Send the invoice summary first.",
		),
	).toContain("cannot be saved");
	// A workspace exclusion holds a stored lesson back; resetting brings it back.
	await setPolicy("workspace", { extraExclusions: ["plain words"] });
	expect(await recalled()).not.toContain(lesson);
	expect((await brief()).memoryLessons[0]).toMatchObject({
		lesson,
		active: false,
		heldBack: true,
	});
	await setPolicy("workspace", {});
	expect(await recalled()).toContain(lesson);

	// A workspace cannot loosen the organization's review requirement.
	await setPolicy("organization", {
		reviewOwnerChat: true,
		activeNoteLimit: 5,
	});
	await setPolicy("workspace", { reviewOwnerChat: false });
	expect(
		await command(
			"Remember for this workspace: tables: Use short table headers.",
		),
	).toContain("waiting for your review");
	expect((await brief()).pending.map((entry) => entry.value)).toEqual([
		{ lesson: "tables: Use short table headers." },
	]);
	await setPolicy("organization", { learnFromOwnerChat: false });
	expect(
		await command("Remember for this workspace: charts: Label every axis."),
	).toContain("does not save decisions from chat");
	// Stored values outside the platform's bounds are ignored.
	await setPolicy("organization", { retentionDays: 0, activeNoteLimit: 5000 });
	expect((await brief()).memoryPolicy).toMatchObject({
		retentionDays: 90,
		activeNoteLimit: 40,
	});
	expect((await brief()).memoryLessons[0]).toMatchObject({
		lesson,
		active: true,
	});
});

test("sandbox memory requires approval, records trusted provenance and only the owning workspace recalls it", async () => {
	const own = await newWorkspaceScope();
	const ws = workspace(own);
	await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
	const revisions = () =>
		runInDurableObject(ws, async (_instance, state) =>
			state.storage.sql
				.exec<{ record: string }>(
					"SELECT record FROM workspace_memory_revisions WHERE key = 'language' ORDER BY revision",
				)
				.toArray()
				.map(
					(row) =>
						JSON.parse(
							row.record,
						) as import("@tedix/agent-governance/types").MemoryRevision,
				),
		);
	const ask = async (code: string) => {
		const turn = await runScriptedTurn(ws, own, "Update workspace memory", [
			{ code },
		]);
		const events = await conversationEvents(ws, own, turn.conversationId);
		const approval = firstOfType(events, "approval.requested");
		if (approval?.type !== "approval.requested")
			throw new Error(`Missing memory approval: ${JSON.stringify(events)}`);
		return { turn, approval };
	};
	const decide = async (approvalId: string) => {
		const result = await decideAsSender(ws, own, approvalId);
		if (result.turnId) await ws.awaitTurn(own, result.turnId, 20_000);
		return result;
	};
	const first = await ask(
		`export default async env => env.memory.write({key:"language",value:"German",review:"approved",provenance:{actor:{id:"forged"},source:{surface:"forged"}}})`,
	);
	expect(first.approval.automatic).toBeUndefined();
	expect(await revisions()).toEqual([]);
	expect((await decide(first.approval.approvalId)).applied).toBe(true);
	const [pending] = await revisions();
	expect(pending).toMatchObject({
		value: "German",
		review: "pending",
		provenance: {
			actor: { id: "u1", kind: "user", organizationId: own.organizationId },
			source: { surface: "workspace_object", traceId: first.turn.turnId },
		},
	});
	await seedWorkspaceApprovalPreference(ws, "auto");
	const approve = await ask(
		`export default async env => { const entry = await env.memory.read("language"); return env.memory.review({revisionId:entry.current.revisionId,decision:"approve",note:"Checked"}); }`,
	);
	expect(approve.approval).not.toHaveProperty("approveAllInTurn");
	expect((await revisions())[0]?.review).toBe("pending");
	expect((await decide(approve.approval.approvalId)).applied).toBe(true);
	expect((await revisions())[0]).toMatchObject({
		review: "approved",
		reviewedBy: "u1",
		reviewNote: "Checked",
	});

	await evictDurableObject(ws);
	await runSettledTurn(ws, own, "What language is saved?", [
		{ text: "German." },
	]);
	const recalled = (await ws.readSystemPrompts(own)).at(-1)!;
	expect(recalled).toContain("<durable_workspace_memory");
	expect(recalled).toContain('"language": "German"');

	const sameOrgOther = { ...own, workspaceId: crypto.randomUUID() };
	const foreignOrg = {
		organizationId: "org_other",
		workspaceId: crypto.randomUUID(),
	};
	await seedWorkspaceRows([sameOrgOther, foreignOrg]);
	for (const isolated of [sameOrgOther, foreignOrg]) {
		const other = workspace(isolated);
		await runSettledTurn(other, isolated, "What language is saved?", [
			{ text: "No memory here." },
		]);
		const prompt = (await other.readSystemPrompts(isolated)).at(-1)!;
		expect(prompt).not.toContain("durable_workspace_memory");
		expect(prompt).not.toContain('"language": "German"');
	}
});
