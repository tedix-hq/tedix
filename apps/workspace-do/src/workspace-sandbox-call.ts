import { withWorkspaceCoreStore } from "./core-store";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import {
	ENDED_CODE_RUN_ERROR,
	type InvokeBinding,
	type WorkspaceCodeRun,
} from "./workspace-binding-call";
import type { TurnRow } from "./workspace-chat-rows";

export interface WorkspaceSandboxCallHost {
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	bindScope(scope: WorkspaceScope): void;
	turn(turnId: string): TurnRow | undefined;
	readonly codeRuns: ReadonlyMap<string, Pick<WorkspaceCodeRun, "id">>;
	invokeBinding: InvokeBinding;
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
			if (host.codeRuns.get(input.turnId)?.id !== input.runId)
				return { ok: false, error: ENDED_CODE_RUN_ERROR };
			return host.invokeBinding(
				scope,
				{
					turnId: input.turnId,
					runId: input.runId,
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
		});
	};
}
