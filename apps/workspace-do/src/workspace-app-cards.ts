import type {
	AppDraftWaiting,
	StagedAppDraft,
} from "@tedix/api-contract/schemas/workspace-app-draft";
import type { WorkspaceScope } from "./env";
import type { BindingTurn } from "./workspace-binding-call";
import type { WorkspaceBindingHost } from "./workspace-bindings-types";

/**
 * What the card for a new app shows: its name, what it is for, the size
 * of each file and the titles of the workspace files it may read. The source
 * itself stays with the held call, so the card never loses the name to a
 * large file.
 */
export function newAppCardInput(request: unknown, mayRead: string[]): unknown {
	if (!request || typeof request !== "object") return request;
	const { name, description, files } = request as Record<string, unknown>;
	return {
		...(typeof name === "string" ? { name: name.slice(0, 120) } : {}),
		...(typeof description === "string"
			? { description: description.slice(0, 2_000) }
			: {}),
		...(mayRead.length ? { mayRead } : {}),
		files:
			files && typeof files === "object" && !Array.isArray(files)
				? Object.fromEntries(
						Object.entries(files)
							.slice(0, 50)
							.map(([path, text]) => [
								path.slice(0, 80),
								`${typeof text === "string" ? text.length : 0} characters`,
							]),
					)
				: {},
	};
}

/** A missing title never hides that the app asks to read a workspace file. */
export function appCardReadTitles(
	host: WorkspaceBindingHost,
	scope: WorkspaceScope,
	turn: BindingTurn,
	request: { reads: unknown },
): Promise<string[]> {
	return host
		.dataPort(scope, turn.actor.kind)
		.readableFileTitles(request.reads)
		.catch(() => ["a file of this workspace"]);
}

export function showStagedAppDraftCard(
	host: WorkspaceBindingHost,
	turn: BindingTurn,
	draft: StagedAppDraft,
) {
	host.store.put(`app-draft-card:${draft.proposalId}`, true);
	host.events.append(turn.conversationId, {
		type: "app_draft.staged",
		turnId: turn.turnId,
		draft,
	});
}

export function draftWaits(
	host: WorkspaceBindingHost,
	turn: BindingTurn,
	stepId: string,
	started: number,
	reason: string,
): { ok: true; value: AppDraftWaiting } {
	host.events.append(turn.conversationId, {
		type: "step.finished",
		turnId: turn.turnId,
		stepId,
		status: "ok",
		durationMs: Date.now() - started,
		summary: "Waiting for review on its card",
	});
	return { ok: true, value: { published: false, reason } };
}
