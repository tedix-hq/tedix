import type { BindingTurn, TurnPolicy } from "./workspace-binding-call";
import type { createWorkspaceMessageQueue } from "./workspace-message-queue";
import { type ApprovalRow, approvalParties } from "./workspace-chat-rows";
import type {
	WorkspaceFileActionResult,
	WorkspaceFileRequest,
} from "@tedix/api-contract/schemas/workspace-file-action";
import {
	folderArchiveTitle,
	isWorkspaceFileAction,
	parseWorkspaceFileAction,
	withChatLocation,
} from "./file-actions";
import { hashArguments } from "@tedix/agent-governance/hash";
import { STAGED_REASON } from "./approval-modes";
import {
	contentDiff,
	sheetDiff,
	sheetTable,
	stagedTitle,
} from "./staged-change-review";
import { STAGED_TTL_MS, STAGED_WORK_PREFIX } from "./staged-change-schema";
import type {
	StagedChanges,
	StagedOutputState,
	StagedRow,
	StagedWorkState,
} from "./staged-change-store";
import {
	STAGED_NOTE,
	SUGGESTED_NOTE,
	type StagedCapture,
	stagedWorkSummary,
} from "./staged-changes";
import type { CreateWorkInput } from "./data-port";
import {
	openedByOthers,
	openPreview,
	suggestedBy,
	suggesterName,
	suggestInDocument,
	suggestionKey,
	takeBackSuggestions,
} from "./document-suggestions";
import type { TenantDataPort } from "./data-port-tenant";
import type { BindingName } from "./binding-names";
import { boundedEventInput, type SqlEventLedger } from "./event-ledger";
import type { ActorKind, WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceStorage } from "./runtime";
import {
	createWorkspaceSandboxCall,
	type WorkspaceSandboxCallHost,
} from "./workspace-sandbox-call";
import {
	createWorkspaceStagedReady,
	type WorkspaceStagedReadyHost,
} from "./workspace-staged-ready";

interface Host extends WorkspaceSandboxCallHost, WorkspaceStagedReadyHost {
	readonly store: WorkspaceStorage;
	readonly staged: StagedChanges;
	readonly events: SqlEventLedger;
	readonly queue: Pick<
		ReturnType<typeof createWorkspaceMessageQueue>,
		"createOrigins"
	>;
	readonly deciding: ReadonlyMap<string, Promise<void>>;
	workspaceFileAction(
		input: WorkspaceFileRequest,
	): Promise<WorkspaceFileActionResult>;
	bindings(
		scope: WorkspaceScope,
		turn: BindingTurn,
		policy: TurnPolicy,
		approvalRequestId: undefined,
		staging: StagedCapture,
	): Record<BindingName, object>;
	readonly env: WorkspaceEnv;
	tenantDataPort(
		scope: WorkspaceScope,
		actorKind: ActorKind,
		turn?: { conversationId: string; turnId: string },
		policy?: Pick<TurnPolicy, "shared">,
	): TenantDataPort;
}

export function createWorkspaceStagedCalls(host: Host) {
	const callBinding = createWorkspaceSandboxCall(host);
	const stagedReady = createWorkspaceStagedReady(host);

	/**
	 * Stage one held call for its conversation. A file write runs its binding
	 * against the pending layer, so an edit changes the staged state exactly
	 * as it would change the file; edits of one file fold into one staged
	 * change pinned to the revision the first one read. A Work call is kept
	 * as asked. The agent gets the staged state and a note that it is not
	 * applied.
	 */
	async function stageCall(
		scope: WorkspaceScope,
		turn: BindingTurn,
		policy: TurnPolicy,
		call: {
			binding: string;
			method: string;
			args: unknown[];
			stepId: string;
			resource: string;
		},
		approvalId: string,
	): Promise<{ ok: true; value: unknown }> {
		const now = new Date();
		const expiresAt = new Date(now.getTime() + STAGED_TTL_MS).toISOString();
		if (call.binding === "work")
			return stageWork(scope, turn, policy, call, approvalId, now, expiresAt);
		if (isWorkspaceFileAction(call.binding, call.method)) {
			// A named tedi executes the call. File access belongs to the sender,
			// just as it does when the approved action is applied.
			const sender = host.turn(turn.turnId);
			if (!policy.personSent || sender?.actor_kind !== "user")
				throw new Error("A person must send the turn");
			const action = withChatLocation(
				parseWorkspaceFileAction(call.binding, call.method, call.args[0]),
				turn.conversationId,
				(conversationId, resourceId) =>
					host.events.chatFileSequence(conversationId, resourceId),
			);
			const { item, openFields, destinationName } =
				await host.workspaceFileAction({
					...scope,
					phase: "prepare",
					action,
					userId: sender.actor_id,
				});
			const argsHash = await hashArguments(call.args);
			const repeated = host.store.exec<{ state: string; approval_id: string }>(
				"SELECT s.state AS state, s.approval_id AS approval_id FROM staged_changes s JOIN approvals a ON a.approval_id = s.approval_id WHERE s.conversation_id = ? AND a.status = 'pending' AND a.binding = ? AND a.method = ? AND a.args_hash = ? LIMIT 1",
				turn.conversationId,
				call.binding,
				call.method,
				argsHash,
			)[0];
			if (repeated)
				return {
					ok: true,
					value: {
						item: JSON.parse(repeated.state),
						...(openFields && { openFields }),
						staged: STAGED_NOTE,
						approvalId: repeated.approval_id,
					},
				};
			const verb =
				{
					setFolder: "Move to folder",
					renameFolder: "Rename folder",
					saveChatFile: "Save to Files",
					setWorkspaceIcon: "Set the icon for",
				}[call.method] ??
				(action.kind === "output" && action.method === "pin" && !action.pinned
					? "Unpin"
					: call.method[0]!.toUpperCase() + call.method.slice(1));
			const destination =
				"title" in action
					? action.title
					: "name" in action
						? action.name
						: "workspaceId" in action
							? (destinationName ?? action.workspaceId)
							: "folderPath" in action
								? (action.folderPath ?? "the top level")
								: "to" in action
									? action.to
									: undefined;
			const title =
				action.kind === "folderArchive"
					? folderArchiveTitle(action.folder)!
					: action.kind === "output" &&
						  action.method === "duplicate" &&
						  action.fields &&
						  action.title
						? `Make “${action.title}” from “${item.name}”${openFields ? `, still empty: ${openFields.slice(0, 5).join(", ")}${openFields.length > 5 ? ` and ${openFields.length - 5} more` : ""}` : ""}`
						: `${verb} “${item.name}”${destination ? ` to “${destination}”` : ""}`;
			insertStaged(turn, call.stepId, approvalId, {
				binding: call.binding,
				method: call.method,
				args: call.args,
				// Replay matches the binding resource (e.g. output), not the file subtype (folder).
				resource: call.resource,
				argsHash,
			});
			host.staged.insert({
				approval_id: approvalId,
				conversation_id: turn.conversationId,
				kind: "file_action",
				target_id: item.id,
				creates: 0,
				title,
				base_revision: null,
				edits: 1,
				state: JSON.stringify(item),
				depends_on: null,
				staged_at: now.toISOString(),
				expires_at: expiresAt,
			});
			host.events.append(turn.conversationId, {
				type: "approval.requested",
				...approvalParties(host.turn(turn.turnId)),
				turnId: turn.turnId,
				stepId: call.stepId,
				approvalId,
				title,
				reason: STAGED_REASON,
				input: boundedEventInput(call.args[0]),
				target: { id: item.id, title: item.name },
				staged: { kind: "file_action", expiresAt },
			});
			return {
				ok: true,
				value: {
					item,
					...(openFields && { openFields }),
					staged: STAGED_NOTE,
					approvalId,
				},
			};
		}

		const capture: StagedCapture = { writes: [] };
		const staging = host.bindings(scope, turn, policy, undefined, capture)[
			call.binding as BindingName
		] as Record<string, (...args: unknown[]) => Promise<unknown>>;
		const value = await staging[call.method]!(...call.args);
		const [write, ...more] = capture.writes;
		if (!write || more.length)
			throw new Error("This change could not be staged; nothing was changed");
		const existing = host.staged.pendingFor(
			turn.conversationId,
			write.outputId,
			"output",
		);
		const creates = write.op === "create";
		if (creates && !existing) {
			// An approval continuation answers the original request, not a new
			// request for another copy. Keep the existing proposal and its content.
			const origins = host.queue.createOrigins(turn.turnId);
			const repeated = host.store
				.exec<{ approval_id: string; turn_id: string }>(
					"SELECT s.approval_id AS approval_id, a.turn_id AS turn_id FROM staged_changes s JOIN approvals a ON a.approval_id = s.approval_id WHERE s.conversation_id = ? AND s.kind = 'output' AND s.creates = 1 AND json_extract(s.state, '$.output.title') = ? AND json_extract(s.state, '$.output.kind') = ? AND (json_extract(s.state, '$.taskResultVersion') IS NOT NULL) = ? ORDER BY s.rowid DESC",
					turn.conversationId,
					write.output.title,
					write.output.kind,
					Number(capture.taskResultVersion !== undefined),
				)
				.find((row) =>
					host.queue
						.createOrigins(row.turn_id)
						.some((id) => origins.includes(id)),
				);
			if (repeated) {
				await host.deciding.get(repeated.approval_id);
				const prior = host.staged.get(repeated.approval_id)!;
				if (prior.status === "pending")
					return {
						ok: true,
						value: {
							...(JSON.parse(prior.state) as StagedOutputState).output,
							staged: STAGED_NOTE,
							approvalId: prior.approval_id,
						},
					};
				if (prior.status === "applied" && prior.result_id)
					return {
						ok: true,
						value: await host
							.tenantDataPort(scope, turn.actor.kind)
							.getOutput(prior.result_id),
					};
				throw new Error(
					"This file creation was already decided and is not pending. Do not propose it again unless the person asks.",
				);
			}
		}
		const taskResultVersion = existing
			? (JSON.parse(existing.state) as StagedOutputState).taskResultVersion
			: capture.taskResultVersion;
		const inDocument =
			write.op === "revise"
				? await suggest(scope, turn, write, existing, approvalId)
				: null;
		const { suggested } = inDocument ?? {};
		const baseRevision =
			inDocument?.baseRevision ??
			(write.op === "revise" ? write.baseRevision : null);
		const applyArgs = creates
			? [
					{
						title: write.output.title,
						content: write.output.content,
						...(taskResultVersion === undefined
							? {}
							: { asTaskResult: true, taskResultVersion }),
					},
				]
			: [
					{
						outputId: write.outputId,
						content: write.output.content,
						expectedRevision: baseRevision,
					},
				];
		const argsHash = await hashArguments(applyArgs);
		const real = creates
			? null
			: await host
					.tenantDataPort(scope, turn.actor.kind)
					.getOutput(write.outputId)
					.catch(() => null);
		const preview =
			suggested && real?.content?.kind === "document"
				? await openPreview(real.content, suggested.by)
				: null;
		const earlier = existing
			? (JSON.parse(existing.state) as StagedOutputState).decided
			: undefined;
		const state: StagedOutputState = {
			output: write.output,
			taskResultVersion,
			...(suggested ? { suggestedBy: suggested.by } : {}),
			...(preview ? { preview: JSON.stringify(preview) } : {}),
			...(suggested && earlier ? { decided: earlier } : {}),
		};
		const title =
			stagedTitle({
				kind: "output",
				creates,
				output: write.output,
				edits: (existing?.edits ?? 0) + 1,
				before: real?.content,
			}) + (taskResultVersion === undefined ? "" : " · Hand in as task result");
		const card = {
			kind: "output" as const,
			expiresAt,
			...(suggested ? { suggested: true as const } : {}),
			// Without the saved sheet to compare with, show what would be saved.
			...(write.output.content?.kind !== "sheet"
				? { diff: preview ?? contentDiff(real?.content, write.output.content) }
				: real?.content?.kind === "sheet"
					? { sheet: sheetDiff(real.content, write.output.content) }
					: { table: sheetTable(write.output.content) }),
		};
		const input = boundedEventInput({
			title: write.output.title,
			kind: write.output.kind,
			...(creates ? {} : { outputId: write.outputId }),
		});
		if (existing) {
			host.store.run(
				"UPDATE approvals SET args = ?, args_hash = ? WHERE approval_id = ?",
				JSON.stringify(applyArgs),
				argsHash,
				existing.approval_id,
			);
			host.staged.fold(existing.approval_id, {
				title,
				state: JSON.stringify(state),
				expiresAt,
				baseRevision,
			});
			host.events.append(turn.conversationId, {
				type: "approval.restaged",
				approvalId: existing.approval_id,
				turnId: turn.turnId,
				stepId: call.stepId,
				title,
				input,
				staged: card,
			});
		} else {
			insertStaged(turn, call.stepId, approvalId, {
				binding: "outputs",
				method: creates ? "create" : "revise",
				args: applyArgs,
				resource: "output",
				argsHash,
			});
			host.staged.insert({
				approval_id: approvalId,
				conversation_id: turn.conversationId,
				kind: "output",
				target_id: write.outputId,
				creates: creates ? 1 : 0,
				title,
				base_revision: baseRevision,
				edits: 1,
				state: JSON.stringify(state),
				depends_on: null,
				staged_at: now.toISOString(),
				expires_at: expiresAt,
			});
			host.events.append(turn.conversationId, {
				type: "approval.requested",
				...approvalParties(host.turn(turn.turnId)),
				turnId: turn.turnId,
				stepId: call.stepId,
				approvalId,
				title,
				reason: STAGED_REASON,
				input,
				...(real ? { target: { id: real.id, title: real.title } } : {}),
				staged: card,
			});
		}
		return {
			ok: true,
			value: {
				...(value as StagedOutputState["output"]),
				...(suggested
					? { revision: suggested.revision, staged: SUGGESTED_NOTE }
					: {}),
				approvalId: existing?.approval_id ?? approvalId,
			},
		};
	}

	/**
	 * Puts a staged edit into the document itself, as suggestions everyone who
	 * reads the chat can also see and decide there. Null when it is staged
	 * outside the document: the file is not a document, suggestions cannot say
	 * the change, or people who cannot read this chat can open the file.
	 */
	async function suggest(
		scope: WorkspaceScope,
		turn: BindingTurn,
		write: Extract<StagedCapture["writes"][number], { op: "revise" }>,
		existing: StagedRow | undefined,
		approvalId: string,
	) {
		const { outputId, output, readRevision } = write;
		const before = suggestedBy(existing);
		if (output.content?.kind !== "document" || (existing && !before))
			return null;
		const files = host.tenantDataPort(scope, turn.actor.kind, turn);
		const by = before ?? (await suggestionKey(approvalId));
		const actorId = turn.actor.id;
		const saved = (await openedByOthers(host.env, scope, outputId))
			? null
			: await suggestInDocument(files, {
					outputId,
					expectedRevision: readRevision,
					wanted: output.content,
					by,
					name: await suggesterName(
						host.env,
						scope.organizationId,
						turn.tediId,
					),
					actorId,
				});
		if (saved)
			return {
				baseRevision: write.baseRevision,
				suggested: { by, revision: saved.revision },
			};
		if (!before) return null;
		// From here on the whole change waits outside the document.
		const cleared = await takeBackSuggestions(files, {
			outputId,
			by,
			actorId,
		});
		const baseRevision = cleared?.revision ?? readRevision;
		output.revision = baseRevision + 1;
		return { baseRevision, suggested: undefined };
	}

	async function stageWork(
		scope: WorkspaceScope,
		turn: BindingTurn,
		policy: TurnPolicy,
		call: { method: string; args: unknown[]; stepId: string },
		approvalId: string,
		now: Date,
		expiresAt: string,
	): Promise<{ ok: true; value: unknown }> {
		const method = call.method as StagedWorkState["method"];
		const input = { ...(call.args[0] as Record<string, unknown>) };
		// The same access the accepted call runs with.
		const port = host.tenantDataPort(scope, turn.actor.kind, turn, policy);
		let targetId: string;
		let targetTitle: string;
		let destination: StagedWorkState["destination"];
		let dependsOn: string | null = null;
		if (method === "create") {
			const item = input as unknown as CreateWorkInput;
			const { title, project, assignee } = await port.checkNewWork(item);
			// Approval rechecks access to these exact IDs; a changed default or
			// another tedi with the same name cannot redirect the approved task.
			input.projectId = project.id;
			delete input.assigneeTedi;
			if (assignee) input.assigneeTediId = assignee.id;
			destination = {
				project: project.name,
				assignee: item.forMe ? "You" : (assignee?.label ?? null),
				needsAcceptance: !item.forMe,
			};
			targetId = `${STAGED_WORK_PREFIX}${crypto.randomUUID()}`;
			targetTitle = title;
		} else {
			const named = String(input.workItemId ?? "");
			const created = named.startsWith(STAGED_WORK_PREFIX)
				? host.staged.creating(turn.conversationId, named)
				: undefined;
			if (named.startsWith(STAGED_WORK_PREFIX) && !created)
				throw new Error("Work Item not found");
			if (created?.result_id) input.workItemId = created.result_id;
			else if (created && created.status !== "pending")
				throw new Error(
					"This Work Item was staged in this chat and is not filed: it was rejected or expired.",
				);
			else if (created) dependsOn = created.approval_id;
			targetId = String(input.workItemId);
			targetTitle =
				created && !created.result_id
					? created.title
					: ((await port.getWork(targetId).catch(() => null))?.title ??
						targetId);
		}
		const args = [input];
		const title = stagedTitle({
			kind: "work",
			method,
			title: targetTitle,
			input,
		});
		insertStaged(turn, call.stepId, approvalId, {
			binding: "work",
			method,
			args,
			resource: "work",
			argsHash: await hashArguments(args),
		});
		const state: StagedWorkState = { method, input, destination };
		host.staged.insert({
			approval_id: approvalId,
			conversation_id: turn.conversationId,
			kind: "work",
			target_id: targetId,
			creates: method === "create" ? 1 : 0,
			title: method === "create" ? targetTitle : title,
			base_revision: null,
			edits: 1,
			state: JSON.stringify(state),
			depends_on: dependsOn,
			staged_at: now.toISOString(),
			expires_at: expiresAt,
		});
		host.events.append(turn.conversationId, {
			type: "approval.requested",
			...approvalParties(host.turn(turn.turnId)),
			turnId: turn.turnId,
			stepId: call.stepId,
			approvalId,
			title,
			reason: STAGED_REASON,
			input: boundedEventInput(input),
			staged: {
				kind: "work",
				expiresAt,
				...(dependsOn ? { dependsOn } : {}),
				...(destination ? { work: destination } : {}),
			},
		});
		const row = host.staged.get(approvalId)!;
		return {
			ok: true,
			value:
				method === "create"
					? {
							...stagedWorkSummary(row),
							staged: STAGED_NOTE,
							approvalId,
							...(destination?.needsAcceptance
								? {
										nextStep:
											"Approving this card files a proposed Work Item. Work must be accepted separately before it can start.",
									}
								: {}),
						}
					: {
							workItemId: targetId,
							change: title,
							staged: STAGED_NOTE,
							approvalId,
						},
		};
	}

	function insertStaged(
		turn: BindingTurn,
		stepId: string,
		approvalId: string,
		call: {
			binding: string;
			method: string;
			args: unknown[];
			resource: string;
			argsHash: string;
		},
	) {
		host.store.run(
			"INSERT INTO approvals (approval_id, turn_id, conversation_id, step_id, binding, method, args, resource, args_hash, actor_id, actor_kind, tedi_id, status, action_class) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'change')",
			approvalId,
			turn.turnId,
			turn.conversationId,
			stepId,
			call.binding,
			call.method,
			JSON.stringify(call.args),
			call.resource,
			call.argsHash,
			turn.actor.id,
			turn.actor.kind,
			turn.tediId ?? null,
		);
	}

	/**
	 * Staged changes nobody decided in time expire with a notice on the
	 * card; nothing is applied. What builds on an expired change expires
	 * with it.
	 */
	function expireStaged(conversationId: string) {
		const now = new Date().toISOString();
		const expire = (row: StagedRow) => {
			if (host.staged.get(row.approval_id)?.status !== "pending") return;
			host.store.delete(`approval-wait:${row.approval_id}`);
			host.store.run(
				"UPDATE approvals SET status = 'expired', decided_by = 'expired', decided_at = ? WHERE approval_id = ? AND status = 'pending'",
				now,
				row.approval_id,
			);
			host.events.append(conversationId, {
				type: "approval.decided",
				approvalId: row.approval_id,
				decision: "deny",
				by: "expired",
				at: now,
				expired: true,
			});
			for (const dependent of host.staged.dependents(row.approval_id))
				expire(dependent);
		};
		for (const row of host.staged.expired(conversationId, now)) expire(row);
	}

	/** A rejected change leaves the document it stands in as suggestions. */
	async function withdrawSuggestions(
		scope: WorkspaceScope,
		approval: ApprovalRow,
		staged: StagedRow,
	): Promise<void> {
		const by = suggestedBy(staged);
		if (by)
			await takeBackSuggestions(
				host.tenantDataPort(scope, approval.actor_kind, {
					conversationId: approval.conversation_id,
					turnId: approval.turn_id,
				}),
				{ outputId: staged.target_id, by, actorId: approval.actor_id },
			);
	}
	return {
		callBinding,
		stageCall,
		stagedReady,
		expireStaged,
		withdrawSuggestions,
	};
}
