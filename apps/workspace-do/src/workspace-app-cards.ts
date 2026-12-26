import {
	APP_RUNTIME_CLIENT_ENTRIES,
	APP_RUNTIME_SERVER_ENTRIES,
	appRuntimeFilesBytes,
} from "@tedix/api-contract/schemas/os-app-runtime";
import type {
	AppDraftWaiting,
	StagedAppDraft,
} from "@tedix/api-contract/schemas/workspace-app-draft";
import type { WorkspaceScope } from "./env";
import type { BindingTurn } from "./workspace-binding-call";
import type { WorkspaceBindingHost } from "./workspace-bindings-types";

// Keep chat replay bounded. A partial client could show a different screen.
const APP_APPROVAL_PREVIEW_MAX_BYTES = 64 * 1024;

/** The held call keeps the full source; only the browser files go to preview. */
export function newAppCardInput(
	request: unknown,
	mayRead: string[],
	showPreview: boolean,
): unknown {
	if (!request || typeof request !== "object") return request;
	const { name, description, files } = request as Record<string, unknown>;
	const entries =
		files && typeof files === "object" && !Array.isArray(files)
			? Object.entries(files).filter(
					(entry): entry is [string, string] => typeof entry[1] === "string",
				)
			: [];
	const previewFiles = Object.fromEntries(
		entries.filter(
			([path]) =>
				path !== "README.md" &&
				!APP_RUNTIME_SERVER_ENTRIES.some((entry) => entry === path),
		),
	);
	return {
		kind: "app.create",
		...(typeof name === "string" ? { name: name.slice(0, 120) } : {}),
		...(typeof description === "string"
			? { description: description.slice(0, 2_000) }
			: {}),
		mayRead,
		files: Object.fromEntries(
			entries
				.slice(0, 50)
				.map(([path, text]) => [
					path.slice(0, 80),
					`${text.length} characters`,
				]),
		),
		...(showPreview &&
		APP_RUNTIME_CLIENT_ENTRIES.some((path) =>
			Object.hasOwn(previewFiles, path),
		) &&
		appRuntimeFilesBytes(previewFiles) <= APP_APPROVAL_PREVIEW_MAX_BYTES
			? { previewFiles }
			: {}),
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
