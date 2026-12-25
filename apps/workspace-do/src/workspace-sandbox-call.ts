import { withWorkspaceCoreStore } from "./core-store";
import { type WorkspaceEnv, type WorkspaceScope } from "./env";
import {
	ENDED_CODE_RUN_ERROR,
	type InvokeBinding,
	type WorkspaceCodeRun,
} from "./workspace-binding-call";
import type { TurnRow } from "./workspace-chat-rows";
import type { createBindingJournal } from "./workspace-binding-journal";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import { runInterruptionCheckCall } from "./test-chat-interruption";
import { isAgentBrowserTurn } from "./workspace-turn-input";

export interface WorkspaceSandboxCallHost {
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly store: WorkspaceStorage;
	readonly events: Pick<SqlEventLedger, "append">;
	bindScope(scope: WorkspaceScope): void;
	turn(turnId: string): TurnRow | undefined;
	readonly codeRuns: ReadonlyMap<string, WorkspaceCodeRun>;
	invokeBinding: InvokeBinding;
	journal: ReturnType<typeof createBindingJournal>;
}

export function createWorkspaceSandboxCall(host: WorkspaceSandboxCallHost) {
	/**
	 * Run a sandbox loopback call only for the code run the turn is waiting
	 * for. Code that timed out, failed or finished may still be executing.
	 */
	return async function callBinding(
		scope: WorkspaceScope,
		input: {
			turnId: string;
			runId: string;
			callKey?: string;
			binding: string;
			method: string;
			args: unknown[];
		},
	): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			const turn = host.turn(input.turnId);
			if (!turn || turn.status !== "running")
				return { ok: false, error: "This turn is no longer running" };
			const run = host.codeRuns.get(input.turnId);
			if (!run || run.id !== input.runId)
				return { ok: false, error: ENDED_CODE_RUN_ERROR };
			const { callKey } = input;
			if (!callKey)
				return {
					ok: false,
					error: "Missing script call identity; nothing was sent.",
				};
			const send = () => {
				if (isAgentBrowserTurn(turn.actor_kind, turn.actor_id))
					return runInterruptionCheckCall(host, {
						...input,
						callKey,
						conversationId: turn.conversation_id,
						actorId: turn.actor_id,
					});
				return host.invokeBinding(
					scope,
					{
						turnId: input.turnId,
						runId: input.runId,
						callKey,
						conversationId: turn.conversation_id,
						actor: {
							id: turn.tedi_id ?? turn.actor_id,
							kind: turn.tedi_id ? "tedi" : turn.actor_kind,
						},
						tediId: turn.tedi_id,
					},
					input.binding,
					input.method,
					input.args,
				);
			};
			return host.journal.dispatch(
				{
					...input,
					callKey,
					conversationId: turn.conversation_id,
				},
				() =>
					host.codeRuns.get(input.turnId)?.id === input.runId &&
					host.turn(input.turnId)?.status === "running",
				send,
			);
		});
	};
}
