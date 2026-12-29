import type { TurnRow, ApprovalRow } from "./workspace-chat-rows";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import { operationAllowed } from "@tedix/api-contract/schemas/os-collaborators";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { withWorkspaceCoreStore } from "./core-store";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import type { OsOutputRow } from "@tedix/db/tenant-store/outputs-schema";
import { executeOutputQuery } from "@tedix/db/queries/durable-sqlite/output-rpc";
import {
	getWorkspaceOutputLocation,
	retireWorkspaceOutputIndex,
} from "@tedix/db/queries/workspace-feed/read";
import { publishOutputProjection } from "@tedix/db/queries/workspace-feed/output-publication";
import { storedOutputBodySearchText } from "@tedix/workspace-feed/output-body-search-text";
import { continuesOutputAutosaveBurst } from "@tedix/api-contract/utils/os-output-autosave";
import { readStoredBody } from "./data-port-output-body";
import type { StagedChanges } from "./staged-change-store";
import type { TenantDataPort } from "./data-port-tenant";
import type { ActorKind, WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceSession } from "./session-access";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import type { WorkspaceStorage } from "./runtime";
import type { ClientFrame } from "./wire-client-frames";
import type { WireControlFrame } from "./wire-control-frames";
import {
	formatStagedOutputFrame,
	formatStagedOutputPreview,
	selectPendingOutputRow,
	type StagedOutputPreview,
} from "./workspace-output-projection-rows";

/**
 * How long a save waits for its file to reach the workspace feed. A slow or
 * failing feed must not hold the save: the file stays pending, publishing
 * carries on in the background and the alarm retries it.
 */
const PROJECTION_WAIT_MS = 250;

/** Storage errors after the object was replaced, as on a deploy; every later call fails too. */
const OBJECT_RESET = /durable object (?:was )?reset|caused object to be reset/i;

interface Host {
	readonly store: WorkspaceStorage;
	scheduleAlarm(due: number): Promise<void>;
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	bindScope(scope: WorkspaceScope): void;
	readonly db: TenantStoreDb;
	readonly staged: StagedChanges;
	turn(turnId: string): TurnRow | undefined;
	diagnostics(): Partial<WorkspaceLogFields>;
	readonly keepaliveMs: number;

	outputTransfers(): Record<string, unknown>;
	initializeOutputs(scope: WorkspaceScope): Promise<void>;
	flushActivity(): Promise<void>;
	projectOutput(
		scope: WorkspaceScope,
		outputId: string,
	): Promise<boolean | undefined>;
	browserSocketSession(
		ws: WebSocket,
		senderId: string,
		conversationId: string,
	): WorkspaceSession | null;
	tenantDataPort(
		scope: WorkspaceScope,
		actorKind: ActorKind,
	): Pick<TenantDataPort, "readStagedOutputBase">;
	control(ws: WebSocket, frame: WireControlFrame): void;
}

export function createWorkspaceOutputProjection(host: Host) {
	/** File publishes to the workspace feed, one at a time and apart from writes. */
	let publishSerial: Promise<void> = Promise.resolve();

	let outputSerial: Promise<void> = Promise.resolve();

	function pendingOutputProjections() {
		return (
			host.store.get<
				Record<string, { scope: WorkspaceScope; generation: string }>
			>("pending-output-projections") ?? {}
		);
	}

	function serializePublish(operation: () => Promise<void>): Promise<void> {
		const next = publishSerial.then(operation);
		publishSerial = next.then(
			() => {},
			() => {},
		);
		return next;
	}

	function serializeOutput<T>(operation: () => Promise<T>): Promise<T> {
		const next = outputSerial.then(operation);
		outputSerial = next.then(
			() => {},
			() => {},
		);
		return next;
	}

	function writeOutputs<T>(write: () => Promise<T>): Promise<T> {
		return serializeOutput(async () => {
			if (host.store.get("output-purge-receipt"))
				throw new Error("Workspace documents have been permanently purged");
			return write();
		});
	}

	async function commitOutput<T>(
		scope: WorkspaceScope,
		outputId: string,
		write: () => Promise<T>,
	): Promise<T> {
		const written = writeOutputs(async () => {
			if (outputMoving(outputId))
				throw new Error("Output transfer in progress or output moved");
			host.store.put("activity-scope", scope);
			// Persist the retry before the write; the alarm publishes what is left.
			await markOutputPending(scope, outputId);
			return write();
		});
		// Publishing waits for this write, whatever its outcome, but no later
		// write waits for publishing: a slow feed cannot hold the queue.
		const published = publishOutput(
			[outputId],
			written.then(
				() => {},
				() => {},
			),
		);
		const value = await written;
		await published;
		return value;
	}

	async function commitOutputFolders(
		scope: WorkspaceScope,
		outputIds: string[],
		write: (ids: string[]) => OsOutputRow[],
	) {
		const { rows, moving } = await writeOutputs(async () => {
			const moving = new Set(outputIds.filter(outputMoving));
			const ids = outputIds.filter((id) => !moving.has(id));
			if (!ids.length) return { rows: [], moving: [...moving] };
			// Commit rows and their projection retry markers together. Missing
			// IDs must not reach the projector, which would retire their index.
			await host.scheduleAlarm(Date.now() + host.keepaliveMs);
			const rows = host.ctx.storage.transactionSync(() => {
				const changed = write(ids);
				if (changed.length) {
					host.store.put("activity-scope", scope);
					markOutputsPending(
						scope,
						changed.map((row) => row.id),
					);
				}
				return changed;
			});
			return { rows, moving: [...moving] };
		});
		if (rows.length)
			await publishOutput(
				rows.map((row) => row.id),
				Promise.resolve(),
			);
		return { rows, moving };
	}

	function outputMoving(outputId: string) {
		return Boolean(
			host.outputTransfers()[outputId] ||
			host.store.get(`document-transfer-owner:${outputId}`) ||
			host.store.get(`incoming-output:${outputId}`) ||
			host.store.get(`transferred-output:${outputId}`),
		);
	}

	async function markOutputPending(scope: WorkspaceScope, outputId: string) {
		markOutputsPending(scope, [outputId]);
		await host.scheduleAlarm(Date.now() + host.keepaliveMs);
	}

	function markOutputsPending(scope: WorkspaceScope, outputIds: string[]) {
		const pending = pendingOutputProjections();
		for (const id of outputIds) {
			host.store.delete(`output-history-before:${id}`);
			pending[id] = { scope, generation: crypto.randomUUID() };
		}
		host.store.put("pending-output-projections", pending);
	}

	/**
	 * Publish one file to the workspace feed after `after`, waiting at most
	 * PROJECTION_WAIT_MS. Other pending files are left to the alarm, so one
	 * slow file no longer rides along on every save of another.
	 */
	function publishOutput(
		outputIds: string[],
		after: Promise<void>,
	): Promise<void> {
		// The caller's core-store scope closes soon after this returns, while a
		// slow publish is still querying it, so publishing opens its own scope.
		const run = after
			.then(() =>
				withWorkspaceCoreStore(
					host.env,
					host.ctx,
					async () => {
						await serializePublish(() => flushOutputProjections(outputIds));
						await host.flushActivity();
					},
					true,
				),
			)
			.catch((error) => {
				// A reset object keeps its pending entry; the next alarm retries it.
				if (!OBJECT_RESET.test(String(error)))
					console.error("Workspace output projection queued for retry", error);
			});
		return Promise.race([
			run,
			new Promise<void>((resolve) => setTimeout(resolve, PROJECTION_WAIT_MS)),
		]);
	}

	async function refreshOutputProjection(
		scope: WorkspaceScope,
		outputId: string,
	): Promise<void> {
		host.bindScope(scope);
		await writeOutputs(async () => {
			if (outputMoving(outputId))
				throw new Error("Output transfer in progress or output moved");
			host.store.put("activity-scope", scope);
			host.store.delete(`output-history-through:${outputId}`);
			await markOutputPending(scope, outputId);
		});
		await publishOutput([outputId], Promise.resolve());
	}

	/** Publish pending files, all of them or only `only`; failures stay pending. */
	async function flushOutputProjections(only?: readonly string[]) {
		for (const [outputId, pending] of Object.entries(
			pendingOutputProjections(),
		)) {
			if (only && !only.includes(outputId)) continue;
			if (
				host.outputTransfers()[outputId] ||
				host.store.get(`document-transfer-owner:${outputId}`) ||
				host.store.get(`transferred-output:${outputId}`)
			)
				continue;
			try {
				const complete = await host.projectOutput(pending.scope, outputId);
				if (complete === false) continue;
				const current = pendingOutputProjections();
				if (current[outputId]?.generation === pending.generation) {
					delete current[outputId];
					host.store.put("pending-output-projections", current);
				}
			} catch (error) {
				// After a reset every remaining file fails the same way.
				if (OBJECT_RESET.test(String(error))) throw error;
				console.error("Workspace output projection queued for retry", error);
			}
		}
	}

	async function projectOutput(scope: WorkspaceScope, outputId: string) {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			const core = coreQueryDb(host.env);
			await host.initializeOutputs(scope);
			const row = await executeOutputQuery(host.db, scope, {
				op: "get",
				outputId,
			});
			if (!row) {
				const params = { organizationId: scope.organizationId, outputId };
				const indexed = await getWorkspaceOutputLocation(core, params);
				// A failed create can leave a pending publish before the file ever exists.
				if (indexed?.workspaceId === scope.workspaceId)
					await retireWorkspaceOutputIndex(core, params);
				return;
			}
			if (row.workspaceId !== scope.workspaceId || !row.currentRevisionId)
				return;
			const revision = await executeOutputQuery(host.db, scope, {
				op: "revision",
				revisionId: row.currentRevisionId,
			});
			const publish = async (
				saved: Omit<NonNullable<typeof revision>, "content">,
				historical = false,
			) => {
				const [previous] = await executeOutputQuery(host.db, scope, {
					op: "history",
					outputId,
					options: { limit: 1, beforeRevision: saved.revision },
				});
				const excerptKey = `output-excerpt:${saved.id}`;
				await publishOutputProjection(core, row, saved, {
					historical,
					continuesBurst: continuesOutputAutosaveBurst(previous, saved),
					excerpt: host.store.get<string>(excerptKey),
					...(!historical &&
					revision &&
					(revision.bodyR2Key || revision.content) &&
					(row.kind === "document" || row.kind === "presentation")
						? {
								readBodySearchText: async () =>
									storedOutputBodySearchText(
										await readStoredBody(host.env.R2_BUCKET, revision),
									),
							}
						: {}),
				});
				host.store.delete(excerptKey);
			};
			if (revision) await publish(revision);
			const throughKey = `output-history-through:${outputId}`;
			const through = host.store.get<number>(throughKey);
			// Advance only from a completely recovered history. An index entry for
			// the previous revision alone cannot prove older coalesced saves arrived.
			if (revision && through != null && through >= revision.revision - 1) {
				host.store.put(throughKey, revision.revision);
				return true;
			}
			// Immutable revisions recover every file save even when notifications coalesced.
			const beforeRevision = host.store.get<number>(
				`output-history-before:${outputId}`,
			);
			const options = {
				limit: 10,
				...(beforeRevision ? { beforeRevision } : {}),
			};
			const history = await executeOutputQuery(host.db, scope, {
				op: "history",
				outputId,
				options,
			});
			for (const saved of [...history].reverse()) await publish(saved, true);
			if (history.length === options.limit) {
				host.store.put(
					`output-history-before:${outputId}`,
					history.at(-1)!.revision,
				);
				return false;
			}
			host.store.delete(`output-history-before:${outputId}`);
			if (revision) host.store.put(throughKey, revision.revision);
			return true;
		});
	}

	async function readStagedOutput(
		ws: WebSocket,
		session: WorkspaceSession & { conversationId: string | null },
		frame: Extract<ClientFrame, { type: "read_staged" }>,
	) {
		if (typeof frame.approvalId !== "string") return;
		const { scope, conversationId, actorId } = session;
		host.bindScope(scope);
		let preview: StagedOutputPreview = null;
		const pending = () =>
			selectPendingOutputRow(
				host.staged.get(frame.approvalId),
				conversationId,
				new Date().toISOString(),
			);
		const staged =
			conversationId && host.browserSocketSession(ws, actorId, conversationId)
				? pending()
				: null;
		if (staged && conversationId) {
			// The approval actor can be the guest tedi. The turn names its sender.
			const [approval] = host.store.exec<ApprovalRow>(
				"SELECT * FROM approvals WHERE approval_id = ? AND conversation_id = ?",
				frame.approvalId,
				conversationId,
			);
			const turn = approval && host.turn(approval.turn_id);
			if (turn?.actor_kind === "user" && turn.actor_id === actorId) {
				try {
					const baseContent =
						staged.base_revision === null
							? null
							: await host
									.tenantDataPort(scope, "user")
									.readStagedOutputBase(staged.target_id, staged.base_revision);
					const role = await readWorkspaceRuntimeRole(
						coreQueryDb(host.env),
						scope,
						session,
					);
					if (
						(staged.creates
							? staged.base_revision === null
							: baseContent !== null) &&
						operationAllowed(role, "outputs.read") &&
						host.browserSocketSession(ws, actorId, conversationId) &&
						pending()?.edits === staged.edits
					) {
						preview = formatStagedOutputPreview(staged, baseContent);
					}
				} catch (error) {
					workspaceLog.warn("Staged output preview unavailable", {
						event: "workspace.staged_preview_failed",
						error,
						...host.diagnostics(),
					});
				}
			}
		}
		host.control(
			ws,
			formatStagedOutputFrame(frame.approvalId, frame.requestId, preview),
		);
	}
	return {
		pendingOutputProjections,
		serializePublish,
		serializeOutput,
		writeOutputs,
		commitOutput,
		commitOutputFolders,
		markOutputPending,
		refreshOutputProjection,
		flushOutputProjections,
		projectOutput,
		readStagedOutput,
		published: () => publishSerial,
	};
}
