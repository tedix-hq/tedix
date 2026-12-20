import {
	WORKSPACE_ROOM_OUTPUT_REVISION_PATH,
	workspaceRoomName,
	type WorkspaceOutputRevisionNotice,
} from "@tedix/api-contract/utils/workspace-room";
import { getOrganizationProfile } from "@tedix/db/queries/organizations/records";
import type { DbQueryClient } from "@tedix/db/query-client";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";

/**
 * Tell everyone who has a workspace open that one of its files has a new
 * revision. The notice goes to the workspace's live room, the connection each
 * open tab already holds for presence, and carries only the file and revision
 * ids: a tab that shows the file then fetches what changed, under its own
 * access check.
 *
 * Best effort by design. The revision is already stored when this runs, so a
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
	env: unknown,
	roomName: string,
	body: string,
) {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), NOTICE_TIMEOUT_MS);
	try {
		const response = await durableObjectStubByName(rooms, env, roomName).fetch(
			new Request(
				`https://room.internal${WORKSPACE_ROOM_OUTPUT_REVISION_PATH}`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body,
					redirect: "manual",
					signal: controller.signal,
				},
			),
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

export async function notifyOutputRevision(
	deps: {
		db: DbQueryClient;
		rooms: DurableObjectNamespace | undefined;
		env: unknown;
		/** Local development serves every organization under one "local" host. */
		development?: boolean;
	},
	output: { organizationId: string; workspaceId: string | null },
	notice: WorkspaceOutputRevisionNotice,
): Promise<void> {
	// A file outside a workspace has no room: nobody edits it live.
	const { rooms } = deps;
	const { workspaceId, organizationId } = output;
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
		tenantSlugs.map((tenantSlug) =>
			postRoomNotice(
				rooms,
				deps.env,
				workspaceRoomName({ tenantSlug, workspaceId }),
				body,
			),
		),
	);
}

/** Tests start from an empty slug cache. */
export function resetOutputRevisionNoticeCache(): void {
	slugs.clear();
}
