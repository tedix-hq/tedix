import { coreQueryDb } from "@tedix/db/core-store/scope";
import { loadWorkspaceAccess } from "@tedix/db/queries/os-workspace-access";
import {
	getLatestOsWorkspaceEventCursor,
	listOsWorkspaceEventsAfter,
	recordOsWorkspaceEvent,
} from "@tedix/db/queries/os-workspace-events";
import {
	grantOsWorkspaceAccess,
	severOsWorkspaceUserAccess,
} from "@tedix/db/queries/os-collaborators/access-grants";
import {
	createOsWorkspace,
	getOsWorkspace,
	updateOsWorkspace,
} from "@tedix/db/queries/os-workspaces/workspaces";
import {
	createOsGadgetExecution,
	getOsGadgetExecution,
} from "@tedix/db/queries/os-workspaces/executions";
import {
	createOsOutput,
	getOsOutput,
	updateOsOutput,
} from "@tedix/db/queries/durable-sqlite/os-outputs";
import { getOsOutputRevision } from "@tedix/db/queries/durable-sqlite/os-output-revisions";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { readDurableObjectJurisdiction } from "@tedix/worker-kit/durable-objects";
import {
	readOutputBody,
	storeOutputBody,
	type OutputBodyBucket,
} from "./data-port-outputs";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import {
	CHANGE_HINT_PILOT_LIMIT,
	type WorkspaceChangeHint,
} from "./event-ledger";
import {
	gadgetPilotBodyKeys,
	gadgetPilotKey,
	prepareGadgetPilot,
	restoreGadgetPilot,
} from "./gadget-definition-pilot";
import {
	gadgetExecutionReceiptPrefix,
	type checkGadgetExecutionReceiptPilot,
} from "./gadget-execution-archive";
import type { checkGadgetStatePilot } from "./gadget-state-pilot";
import { deleteGadgetState } from "./gadget-state";

export type WorkspaceRecoveryPhase = "prepare" | "restore" | "verify";
/** Internal follow-up to restore: resets the object in its own call. */
export type WorkspaceRecoveryDrillPhase = WorkspaceRecoveryPhase | "restart";

export async function workspaceRecoveryScope(
	organizationId: string,
	agentId: string,
	drillId: string,
): Promise<WorkspaceScope> {
	const hash = await sha256Hex(
		JSON.stringify(["workspace-recovery-v1", organizationId, agentId, drillId]),
	);
	return {
		organizationId,
		workspaceId: `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`,
	};
}

interface FixtureOutput {
	id: string;
	revisionId: string;
	bodyKey: string;
	expectedSha256: string;
}

/** A document or sheet body object copied byte for byte under the drill prefix. */
interface BackedUpBody {
	key: string;
	sha256: string;
}

type Receipt =
	| { state: "preparing" }
	| {
			state: "prepared" | "restarting" | "verified";
			bookmark: string;
			capturedAt: string;
			outputs: FixtureOutput[];
			bodyKeys: string[];
			backup?: BackedUpBody[];
			ownerId: string;
			revokedId: string;
			executionId: string;
			executionSha256: string;
			gadgetId?: string;
			eventPilot?: { checkpoint: EventWitness; replay: EventWitness };
			receiptPilot?: Awaited<
				ReturnType<typeof checkGadgetExecutionReceiptPilot>
			> & {
				gadgetId: string;
			};
			statePilot?: Awaited<ReturnType<typeof checkGadgetStatePilot>> & {
				gadgetId: string;
			};
	  };

interface EventWitness {
	head: number;
	count: number;
	historySha256: string;
}

function orderedChangeHints(history: WorkspaceChangeHint[]): string {
	return JSON.stringify(history.map(({ cursor, kind }) => [cursor, kind]));
}

async function eventWitness(
	history: WorkspaceChangeHint[],
): Promise<EventWitness> {
	return {
		head: history.at(-1)?.cursor ?? 0,
		count: history.length,
		historySha256: await sha256Hex(orderedChangeHints(history)),
	};
}

function requireEventParity(
	actual: EventWitness,
	expected: EventWitness,
): void {
	if (
		actual.head !== expected.head ||
		actual.count !== expected.count ||
		actual.historySha256 !== expected.historySha256
	)
		throw new Error("Workspace event head or replay history diverged");
}

const markerKey = "workspace-recovery-drill-marker";
const eventsReplayedMarker = "event replay verified";

export async function runWorkspaceRecoveryDrill(input: {
	ctx: DurableObjectState;
	db: TenantStoreDb;
	env: WorkspaceEnv;
	scope: WorkspaceScope;
	phase: WorkspaceRecoveryDrillPhase;
	agentId: string;
	copyExecution(
		executionId: string,
		output: string,
	): Promise<{ sha256: string }>;
	readExecution(executionId: string, sha256: string): Promise<string>;
	readChangeHints(scope: WorkspaceScope, after?: number): WorkspaceChangeHint[];
	replayChangeHints(expectedHead: number, hints: WorkspaceChangeHint[]): void;
	pilotExecutionReceipt(
		phase: "copy" | "verify",
		gadgetId: string,
		executionId: string,
	): ReturnType<typeof checkGadgetExecutionReceiptPilot>;
	pilotGadgetState(
		phase: "copy" | "verify",
		gadgetId: string,
	): ReturnType<typeof checkGadgetStatePilot>;
	restart: () => void;
}) {
	const { ctx, db, env, scope, phase, restart } = input;
	const shared = coreQueryDb(env);
	if (readDurableObjectJurisdiction(env) !== "eu") {
		throw new Error("Workspace recovery requires a reserved EU fixture");
	}
	const bucket = env.R2_BUCKET;
	const drillPrefix = `workspace-recovery-drill/v1/${encodeURIComponent(scope.organizationId)}/${encodeURIComponent(scope.workspaceId)}`;
	const receiptKey = `${drillPrefix}/receipt.json`;
	const backupKey = (key: string) => `${drillPrefix}/backup/${key}`;
	const object = await bucket.get(receiptKey);
	const prior = object ? await object.json<Receipt>() : null;
	const sourceHistory = () =>
		listOsWorkspaceEventsAfter(shared, {
			organizationId: scope.organizationId,
			workspaceId: scope.workspaceId,
			after: 0,
			limit: CHANGE_HINT_PILOT_LIMIT + 1,
		});
	const catchUpEvents = async (
		expectedHead: number,
		restoredReplay?: EventWitness,
	) => {
		const source = await sourceHistory();
		const expected = await eventWitness(source);
		if (
			expected.head !==
			(await getLatestOsWorkspaceEventCursor(shared, {
				organizationId: scope.organizationId,
				workspaceId: scope.workspaceId,
			}))
		)
			throw new Error("Workspace event source moved while reading the pilot");
		if (restoredReplay) requireEventParity(expected, restoredReplay);
		const suffix = source.filter(({ cursor }) => cursor > expectedHead);
		const actual = ctx.storage.transactionSync(() => {
			input.replayChangeHints(expectedHead, suffix);
			const history = input.readChangeHints(scope);
			if (
				orderedChangeHints(history) !== orderedChangeHints(source) ||
				orderedChangeHints(input.readChangeHints(scope, expectedHead)) !==
					orderedChangeHints(suffix)
			)
				throw new Error("Workspace event head or replay history diverged");
			if (restoredReplay) ctx.storage.kv.put(markerKey, eventsReplayedMarker);
			return history;
		});
		return eventWitness(actual);
	};
	if (phase === "prepare") {
		if (prior?.state === "preparing")
			throw new Error("Use a fresh drill ID after interrupted preparation");
		if (prior) return recoveryResult(prior);
		const reserved = await bucket.put(
			receiptKey,
			JSON.stringify({ state: "preparing" }),
			{
				onlyIf: { etagDoesNotMatch: "*" },
			},
		);
		if (!reserved)
			throw new Error("Workspace recovery fixture is already reserved");
		if (await getOsWorkspace(shared, scope))
			throw new Error("Workspace recovery ID is already in use");
		const witness = scope.workspaceId;
		const now = new Date().toISOString();
		const ownerId = crypto.randomUUID();
		const revokedId = crypto.randomUUID();
		const directory = await createOsWorkspace(shared, {
			id: scope.workspaceId,
			organizationId: scope.organizationId,
			name: scope.workspaceId,
			status: "active",
			visibility: "private",
			ownerUserId: ownerId,
			createdByKind: "external_agent",
			createdById: input.agentId,
		});
		await grantOsWorkspaceAccess(shared, {
			...scope,
			now,
			edges: [
				{
					kind: "user",
					sharerUserId: ownerId,
					targetUserId: revokedId,
					targetEmail: null,
					targetName: null,
					role: "use",
				},
			],
		});
		if (!(await loadWorkspaceAccess(shared, directory, revokedId)).role) {
			throw new Error("Workspace recovery fixture grant was not observed");
		}
		await severOsWorkspaceUserAccess(shared, {
			...scope,
			now,
			targetUserId: revokedId,
			keepEdges: [],
		});
		if (
			(await loadWorkspaceAccess(shared, directory, revokedId)).role !== null
		) {
			throw new Error("Workspace recovery fixture revocation was not observed");
		}
		const executionId = crypto.randomUUID();
		const gadgetId = crypto.randomUUID();
		const execution = await input.copyExecution(
			executionId,
			JSON.stringify({ witness }),
		);
		const executionFixture = {
			...scope,
			gadgetId,
			grantedCapabilities: '["app.call"]',
			policyDecision: '{"allowed":true,"reasons":[]}',
			runtimeEnvironment: env.ENVIRONMENT,
			createdByKind: "external_agent",
			createdById: input.agentId,
		} as const;
		await createOsGadgetExecution(shared, {
			...executionFixture,
			id: executionId,
			status: "completed",
			createdAt: now,
			completedAt: now,
			workspaceOutputSha256: execution.sha256,
		});
		await createOsGadgetExecution(shared, {
			...executionFixture,
			id: crypto.randomUUID(),
			status: "failed",
			createdAt: new Date(Date.parse(now) + 1).toISOString(),
			completedAt: new Date(Date.parse(now) + 1).toISOString(),
		});
		await createOsGadgetExecution(shared, {
			...executionFixture,
			id: crypto.randomUUID(),
			status: "denied",
			createdAt: new Date(Date.parse(now) - 1).toISOString(),
			completedAt: new Date(Date.parse(now) - 1).toISOString(),
		});
		const receiptPilot = {
			...(await input.pilotExecutionReceipt("copy", gadgetId, executionId)),
			gadgetId,
		};
		const statePilot = {
			...(await input.pilotGadgetState("copy", gadgetId)),
			gadgetId,
		};

		const bodyWitness = crypto.randomUUID();
		const bodies = {
			document: JSON.stringify({
				kind: "document",
				blocks: [{ type: "paragraph", text: bodyWitness }],
			}),
			sheet: JSON.stringify({
				kind: "sheet",
				columns: ["Recovery"],
				rows: [[bodyWitness]],
			}),
		};
		const outputs: FixtureOutput[] = [];
		const bodyKeys = new Set<string>();
		const captureBucket: OutputBodyBucket = {
			get: (key) => bucket.get(key),
			put: (...args) => {
				bodyKeys.add(args[0]);
				return bucket.put(...args);
			},
		};
		for (const kind of ["document", "sheet"] as const) {
			const id = crypto.randomUUID();
			const revisionId = crypto.randomUUID();
			const body = bodies[kind];
			const stored = await storeOutputBody(
				captureBucket,
				scope.organizationId,
				body,
			);
			const { revision } = await createOsOutput(
				db,
				{
					...scope,
					id,
					kind,
					title: witness,
					currentRevisionId: revisionId,
					createdByKind: "service",
					createdById: "workspace-recovery-drill",
				},
				{
					organizationId: scope.organizationId,
					id: revisionId,
					outputId: id,
					revision: 1,
					content: "",
					...stored,
					createdByKind: "service",
					createdById: "workspace-recovery-drill",
				},
			);
			outputs.push({
				id,
				revisionId,
				bodyKey: stored.bodyR2Key,
				expectedSha256: await sha256Hex(await readOutputBody(bucket, revision)),
			});
		}
		// The independent copy restore reads back; verify never rewrites a body.
		const backup: BackedUpBody[] = [];
		for (const key of bodyKeys) {
			const source = await bucket.get(key);
			if (!source) throw new Error("Workspace recovery body was not stored");
			const bytes = await source.arrayBuffer();
			const sha256 = await sha256Hex(bytes);
			await bucket.put(backupKey(key), bytes, { sha256 });
			backup.push({ key, sha256 });
		}
		const gadget = await prepareGadgetPilot(
			shared,
			ctx.storage,
			bucket,
			scope,
			input.agentId,
		);
		const checkpoint = await catchUpEvents(0);
		if (checkpoint.count < 2)
			throw new Error("Workspace event pilot needs an ordered source history");
		let denied = false;
		try {
			input.readChangeHints({ ...scope, workspaceId: crypto.randomUUID() });
		} catch (error) {
			if (
				!(error instanceof Error) ||
				error.message !== "TenantStore scope does not match this object"
			)
				throw error;
			denied = true;
		}
		if (!denied)
			throw new Error("Workspace event pilot allowed another workspace");
		await ctx.storage.put(markerKey, witness);
		const bookmark = await ctx.storage.getCurrentBookmark();
		const capturedAt = new Date().toISOString();
		const tail = await recordOsWorkspaceEvent(shared, {
			organizationId: scope.organizationId,
			workspaceId: scope.workspaceId,
			kind: "access",
		});
		const replay = await catchUpEvents(checkpoint.head);
		if (replay.head !== tail || replay.count !== checkpoint.count + 1)
			throw new Error(
				"Workspace event pilot did not advance by its replay event",
			);
		ctx.storage.kv.delete(`${gadgetExecutionReceiptPrefix}${executionId}`);
		deleteGadgetState(ctx.storage, gadgetId);
		for (const output of outputs) {
			await updateOsOutput(
				db,
				{ ...scope, outputId: output.id },
				{ title: "After recovery point" },
			);
		}
		await ctx.storage.delete(gadgetPilotKey);
		await ctx.storage.put(markerKey, "After recovery point");
		const prepared = {
			state: "prepared" as const,
			bookmark,
			capturedAt,
			outputs,
			bodyKeys: [...bodyKeys, ...gadgetPilotBodyKeys(scope, gadget)],
			backup,
			ownerId,
			revokedId,
			executionId,
			executionSha256: execution.sha256,
			gadgetId: gadget.definition.id,
			eventPilot: { checkpoint, replay },
			receiptPilot,
			statePilot,
		};
		await bucket.put(receiptKey, JSON.stringify(prepared));
		return recoveryResult(prepared);
	}

	if (!prior || prior.state === "preparing")
		throw new Error("Workspace recovery checkpoint is unavailable");
	if (prior.state === "verified") return recoveryResult(prior);
	if (!prior.backup)
		throw new Error("Use a fresh drill ID; this fixture has no body backup");

	if (phase === "restart") {
		if (
			prior.state === "restarting" &&
			(await ctx.storage.get(markerKey)) === "After recovery point"
		)
			restart();
		return recoveryResult(prior);
	}

	if (phase === "restore") {
		const current = await ctx.storage.get(markerKey);
		if (current === scope.workspaceId || current === eventsReplayedMarker)
			return recoveryResult(prior);
		if (current !== "After recovery point")
			throw new Error("Workspace recovery fixture diverged");
		const directory = await getOsWorkspace(shared, scope);
		if (
			directory?.ownerUserId !== prior.ownerId ||
			directory.createdById !== input.agentId
		) {
			throw new Error("Workspace recovery directory diverged");
		}
		await updateOsWorkspace(shared, scope, { status: "archived" });
		// Only delete bodies with content unique to this reserved fixture.
		await bucket.delete(prior.bodyKeys);
		for (const { key, sha256 } of prior.backup) {
			const copy = await bucket.get(backupKey(key));
			if (!copy) throw new Error("Workspace recovery backup is missing a body");
			// R2 rejects the write unless the backup bytes match their digest.
			await bucket.put(key, await copy.arrayBuffer(), { sha256 });
		}
		await ctx.storage.onNextSessionRestoreBookmark(prior.bookmark);
		const restarting = { ...prior, state: "restarting" } as const;
		await bucket.put(receiptKey, JSON.stringify(restarting));
		return recoveryResult(restarting);
	}

	const marker = await ctx.storage.get(markerKey);
	if (marker !== scope.workspaceId && marker !== eventsReplayedMarker)
		throw new Error("Workspace storage restore has not been observed");
	// A fresh view skips the in-memory sheet cache, so every body comes from R2.
	const restoredBodies: OutputBodyBucket = {
		get: (key) => bucket.get(key),
		put: () => {
			throw new Error("Workspace recovery verify must not write bodies");
		},
	};
	for (const output of prior.outputs) {
		const row = await getOsOutput(db, { ...scope, outputId: output.id });
		const revision = await getOsOutputRevision(db, {
			organizationId: scope.organizationId,
			revisionId: output.revisionId,
		});
		if (
			row?.title !== scope.workspaceId ||
			row.currentRevisionId !== output.revisionId ||
			!revision
		) {
			throw new Error("Workspace document or sheet metadata did not restore");
		}
		if (
			revision.bodyR2Key !== output.bodyKey ||
			(await sha256Hex(await readOutputBody(restoredBodies, revision))) !==
				output.expectedSha256
		) {
			throw new Error("Workspace document or sheet body did not restore");
		}
	}
	const directory = await getOsWorkspace(shared, scope);
	if (
		!directory ||
		directory.visibility !== "private" ||
		directory.ownerUserId !== prior.ownerId ||
		directory.createdById !== input.agentId
	) {
		throw new Error("Workspace recovery directory diverged");
	}
	if (prior.gadgetId) {
		await restoreGadgetPilot(
			shared,
			ctx.storage,
			bucket,
			scope,
			prior.gadgetId,
		);
	}
	const restored =
		directory.status === "archived"
			? await updateOsWorkspace(shared, scope, { status: "active" })
			: directory;
	if (
		!restored ||
		(await loadWorkspaceAccess(shared, restored, prior.ownerId)).role !==
			"build" ||
		(await loadWorkspaceAccess(shared, restored, prior.revokedId)).role !== null
	) {
		throw new Error("Workspace directory access did not recover");
	}
	const execution = await getOsGadgetExecution(shared, {
		...scope,
		executionId: prior.executionId,
	});
	if (
		execution?.workspaceId !== scope.workspaceId ||
		execution.workspaceOutputSha256 !== prior.executionSha256 ||
		(await input.readExecution(prior.executionId, prior.executionSha256)) !==
			JSON.stringify({ witness: scope.workspaceId })
	) {
		throw new Error("Workspace execution archive did not recover");
	}
	if (prior.eventPilot) {
		const { checkpoint, replay } = prior.eventPilot;
		const restored = await eventWitness(input.readChangeHints(scope));
		if (marker === scope.workspaceId) {
			requireEventParity(restored, checkpoint);
			await catchUpEvents(checkpoint.head, replay);
		} else {
			requireEventParity(restored, replay);
		}
	}
	if (prior.receiptPilot) {
		const { gadgetId, ...expected } = prior.receiptPilot;
		const actual = await input.pilotExecutionReceipt(
			"verify",
			gadgetId,
			prior.executionId,
		);
		if (JSON.stringify(actual) !== JSON.stringify(expected))
			throw new Error(
				"Execution receipt, output or page position did not restore",
			);
	}
	if (prior.statePilot) {
		const { gadgetId, ...expected } = prior.statePilot;
		const actual = await input.pilotGadgetState("verify", gadgetId);
		if (JSON.stringify(actual) !== JSON.stringify(expected))
			throw new Error("Gadget state, history or epoch fence did not restore");
	}
	const verified = { ...prior, state: "verified" } as const;
	await bucket.put(receiptKey, JSON.stringify(verified));
	return recoveryResult(verified);
}

function recoveryResult(receipt: Exclude<Receipt, { state: "preparing" }>) {
	const { state, capturedAt, eventPilot, receiptPilot, statePilot } = receipt;
	return { state, capturedAt, eventPilot, receiptPilot, statePilot };
}
