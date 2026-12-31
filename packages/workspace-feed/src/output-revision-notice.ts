import {
	WORKSPACE_ROOM_APP_STATE_PATH,
	WORKSPACE_ROOM_OUTPUT_REVISION_PATH,
	workspaceRoomName,
	documentRoomName,
	WORKSPACE_ROOM_OUTPUT_COMMENTS_PATH,
	type WorkspaceAppStateNotice,
	type WorkspaceOutputCommentsNotice,
	type WorkspaceOutputRevisionNotice,
} from "@tedix/api-contract/utils/workspace-room";
import { getOrganizationProfile } from "@tedix/db/queries/organizations/records";
import type { DbQueryClient } from "@tedix/db/query-client";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";

/**
 * Tell everyone who has a workspace open that one of its files has a new
 * revision, or that an app changed its own state. The notice goes to the
 * workspace's live room, the connection each open tab already holds for
 * presence, and carries only ids: a tab that shows the file or the app then
 * fetches what changed, under its own access check.
 *
 * Best effort by design. The change is already stored when this runs, so a
 * notice that cannot be delivered never fails or delays a save for long; a tab
 * that missed one catches up when its connection returns or on its next save.
 */

/** An organization's slug rarely changes; one read per isolate is enough. */
const slugs = new Map<string, string>();
const NOTICE_TIMEOUT_MS = 1_500;
const SAFE_ERROR_NAMES = new Set([
	"Error",
	"TypeError",
	"AbortError",
	"TimeoutError",
]);

function safeErrorName(error: unknown): string {
	if (error instanceof Error && SAFE_ERROR_NAMES.has(error.name))
		return error.name;
	return "UnknownError";
}

function warnNoticeFailure(reason: string, errorName: string, status?: number) {
	console.warn({
		component: "os-output-revision-notice",
		event: "notice.failed",
		outcome: "skipped",
		reason,
		errorName,
		...(status === undefined ? {} : { status }),
	});
}

async function postRoomNotice(
	rooms: DurableObjectNamespace,
	roomName: string,
	path: string,
	body: string,
) {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), NOTICE_TIMEOUT_MS);
	try {
		// People join this room through Tedix OS, which opens it without a
		// jurisdiction. The sender's own DO_JURISDICTION must not apply: the same
		// name under a jurisdiction is a different room, with nobody in it.
		const response = await durableObjectStubByName(rooms, {}, roomName).fetch(
			new Request(`https://room.internal${path}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body,
				redirect: "manual",
				signal: controller.signal,
			}),
		);
		void response.body?.cancel().catch(() => undefined);
		if (!response.ok)
			warnNoticeFailure("room_http_error", "HttpError", response.status);
	} catch (error) {
		if (controller.signal.aborted)
			warnNoticeFailure("room_timeout", "TimeoutError");
		else warnNoticeFailure("room_request_failed", safeErrorName(error));
	} finally {
		clearTimeout(timeout);
	}
}

interface NoticeDeps {
	db: DbQueryClient;
	rooms: DurableObjectNamespace | undefined;
	/** Local development serves every organization under one "local" host. */
	development?: boolean;
}

export function notifyOutputRevision(
	deps: NoticeDeps,
	output: { organizationId: string; workspaceId: string | null; kind?: string },
	notice: WorkspaceOutputRevisionNotice,
): Promise<void> {
	return notifyWorkspaceRoom(
		deps,
		output,
		WORKSPACE_ROOM_OUTPUT_REVISION_PATH,
		notice,
		output.kind === "document",
	);
}

/** Tell open screens of an app that its own state changed. */
export function notifyAppState(
	deps: NoticeDeps,
	app: { organizationId: string; workspaceId: string },
	notice: WorkspaceAppStateNotice,
): Promise<void> {
	return notifyWorkspaceRoom(deps, app, WORKSPACE_ROOM_APP_STATE_PATH, notice);
}

/** Tell open screens of a file that its comments changed. */
export function notifyOutputComments(
	deps: NoticeDeps,
	output: { organizationId: string; workspaceId: string | null },
	notice: WorkspaceOutputCommentsNotice,
): Promise<void> {
	return notifyWorkspaceRoom(
		deps,
		output,
		WORKSPACE_ROOM_OUTPUT_COMMENTS_PATH,
		notice,
	);
}

async function notifyWorkspaceRoom(
	deps: NoticeDeps,
	scope: { organizationId: string; workspaceId: string | null },
	path: string,
	notice:
		| WorkspaceOutputRevisionNotice
		| WorkspaceAppStateNotice
		| WorkspaceOutputCommentsNotice,
	alsoDocument = false,
): Promise<void> {
	// A file outside a workspace has no room: nobody edits it live.
	const { rooms } = deps;
	const { workspaceId, organizationId } = scope;
	if (!rooms || !workspaceId) return;
	let slug = slugs.get(organizationId);
	try {
		if (!slug) {
			slug =
				(await getOrganizationProfile(deps.db, organizationId))?.slug ??
				undefined;
			if (!slug) {
				warnNoticeFailure(
					"organization_slug_missing",
					"MissingOrganizationSlug",
				);
				return;
			}
			slugs.set(organizationId, slug);
		}
	} catch (error) {
		warnNoticeFailure("organization_lookup_failed", safeErrorName(error));
		return;
	}
	const body = JSON.stringify(notice);
	const tenantSlugs =
		deps.development && slug !== "local" ? [slug, "local"] : [slug];
	await Promise.all(
		tenantSlugs.flatMap((tenantSlug) => {
			const workspace = postRoomNotice(
				rooms,
				workspaceRoomName({ tenantSlug, workspaceId }),
				path,
				body,
			);
			if (!alsoDocument || !("revisionId" in notice)) return [workspace];
			// A save's sequence belongs to the room it was edited in. During a
			// rollout an old tab may still save from the workspace stream. The
			// document editor stamps its own saves; other saves are reconciled
			// by reading the canonical revision.
			const { liveSeq: _liveSeq, ...saved } = notice;
			return [
				workspace,
				postRoomNotice(
					rooms,
					documentRoomName({
						tenantSlug,
						workspaceId,
						outputId: notice.outputId,
					}),
					path,
					JSON.stringify(saved),
				),
			];
		}),
	);
}

/** Tests start from an empty slug cache. */
export function resetOutputRevisionNoticeCache(): void {
	slugs.clear();
}
