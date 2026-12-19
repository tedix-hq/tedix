import { loadWorkspaceAccess } from "@tedix/db/queries/os-workspace-access/load-access";
import { recordOsWorkspaceEvent } from "@tedix/db/queries/os-workspace-events";
import {
	grantOsWorkspaceAccess,
	severOsWorkspaceUserAccess,
} from "@tedix/db/queries/os-collaborators/access-grants";
import {
	createOsWorkspace,
	getOsWorkspace,
} from "@tedix/db/queries/os-workspaces/workspaces";
import { createOsGadgetExecution } from "@tedix/db/queries/os-workspaces/executions";
import {
	createOsOutput,
	updateOsOutput,
} from "@tedix/db/queries/durable-sqlite/os-outputs";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	readOutputBody,
	storeOutputBody,
	type OutputBodyBucket,
} from "./data-port-outputs";
import {
	gadgetPilotBodyKeys,
	gadgetPilotKey,
	prepareGadgetPilot,
} from "./gadget-definition-pilot";
import { gadgetExecutionReceiptPrefix } from "./gadget-execution-archive";
import { deleteGadgetState } from "./gadget-state";
import { catchUpRecoveryEvents } from "./workspace-recovery-events";
import {
	afterRecoveryPointMarker,
	markerKey,
	type BackedUpBody,
	type FixtureOutput,
	type WorkspaceRecoveryContext,
	type WorkspaceRecoveryReceipt,
} from "./workspace-recovery-record";

export async function prepareWorkspaceRecovery(
	context: WorkspaceRecoveryContext,
): Promise<WorkspaceRecoveryReceipt> {
	const { input, shared, bucket, backupKey } = context;
	const { ctx, db, env, scope } = input;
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
	if ((await loadWorkspaceAccess(shared, directory, revokedId)).role !== null) {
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
	const checkpoint = await catchUpRecoveryEvents(context, 0);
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
	const replay = await catchUpRecoveryEvents(context, checkpoint.head);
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
	await ctx.storage.put(markerKey, afterRecoveryPointMarker);
	return {
		state: "prepared",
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
}
