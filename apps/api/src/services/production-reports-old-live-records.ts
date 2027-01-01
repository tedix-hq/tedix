/**
 * One-time: count, then delete, what live document rooms stored before their
 * copies moved to `copy:`. Rooms are asked one listing page at a time and wake
 * only for that. Delete removes a batch per request, one room after another.
 * Remove once it has run.
 *
 * The first cursor is `all` or `org:<organizationId>` (only that organization's
 * files); a delete needs it, a count means `all` without it.
 */
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	ROOM_OLD_LIVE_RECORDS_PATH,
	type RoomOldLiveRecords,
	type RoomOldLiveRecordsRequest,
} from "@tedix/api-contract/utils/workspace-room";
import { listOrganizationOutputIds } from "@tedix/db/queries/old-live-records-report";
import {
	durableObjectIdFromString,
	durableObjectNamespace,
} from "@tedix/worker-kit/durable-objects";
import {
	cloudflareGet,
	cloudflareReportCredentials,
	findNamespaceId,
} from "./production-reports-cloudflare";
import {
	ProductionReportCursorError,
	type ProductionReportRun,
	type ProductionReportRunInput,
} from "./production-reports-types";

const LIST_PAGE = 50;
const PARALLEL = 10;
const ROOM_TIMEOUT_MS = 5_000;
/** Time a page of rooms needs at most in practice. */
const PAGE_RESERVE_MS = 6_000;

async function run(
	input: ProductionReportRunInput,
	remove: boolean,
): Promise<ProductionReportRun> {
	const { env } = input.context;
	const credentials = cloudflareReportCredentials(env);
	if (!credentials) throw new Error("Cloudflare report token unavailable");
	const [scope = "", namespaceId = "", listCursor = ""] = (
		input.cursor || (remove ? "" : "all")
	)
		.split("|")
		.map(decodeURIComponent);
	if (scope !== "all" && !scope.startsWith("org:"))
		throw new ProductionReportCursorError(
			"The first cursor is `all` or `org:<organizationId>`",
		);
	const outputIds =
		scope === "all"
			? undefined
			: await listOrganizationOutputIds(input.context.db, scope.slice(4));
	const namespace =
		namespaceId || (await findNamespaceId(credentials, "CollabRoom"));
	const rooms = env.APP_DRAFT_ROOM as DurableObjectNamespace;

	const ask = async (
		id: string,
		body: RoomOldLiveRecordsRequest,
	): Promise<RoomOldLiveRecords> => {
		const response = await durableObjectNamespace(rooms, env)
			.get(durableObjectIdFromString(rooms, env, id))
			.fetch(`https://collab.internal${ROOM_OLD_LIVE_RECORDS_PATH}`, {
				method: "POST",
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(ROOM_TIMEOUT_MS),
			});
		if (!response.ok) throw new Error("The room did not answer");
		return response.json();
	};

	const total = {
		rooms: 0,
		roomsUnavailable: 0,
		roomsWithRecords: 0,
		recoveryRecords: 0,
		oldCopies: 0,
		oldCopyKeys: 0,
		unsavedOldCopies: 0,
		otherKeys: 0,
		deletedKeys: 0,
	};
	const visit = async (id: string) => {
		try {
			let found = await ask(id, { delete: remove, outputIds });
			total.rooms++;
			if (found.recoveryRecords + found.oldCopyKeys + found.otherKeys > 0)
				total.roomsWithRecords++;
			total.recoveryRecords += found.recoveryRecords;
			total.oldCopies += found.oldCopies;
			total.oldCopyKeys += found.oldCopyKeys;
			total.unsavedOldCopies += found.unsavedOldCopies;
			total.otherKeys += found.otherKeys;
			total.deletedKeys += found.deletedKeys;
			while (found.more && Date.now() < input.deadline) {
				found = await ask(id, { delete: remove, outputIds });
				total.deletedKeys += found.deletedKeys;
			}
			// A room left unfinished counts as not done; run the delete again.
			if (found.more) total.roomsUnavailable++;
		} catch {
			total.roomsUnavailable++;
		}
	};

	let cursor = listCursor;
	let done = false;
	do {
		const json = await cloudflareGet(
			credentials,
			`/workers/durable_objects/namespaces/${encodeURIComponent(namespace)}/objects`,
			{ limit: String(LIST_PAGE), ...(cursor ? { cursor } : {}) },
		);
		if (!Array.isArray(json.result))
			throw new Error("Cloudflare object listing is incomplete");
		const ids = json.result.flatMap((entry) =>
			isRecord(entry) &&
			entry.hasStoredData === true &&
			typeof entry.id === "string"
				? [entry.id]
				: [],
		);
		const parallel = remove ? 1 : PARALLEL;
		for (let at = 0; at < ids.length; at += parallel)
			await Promise.all(ids.slice(at, at + parallel).map(visit));
		const info = isRecord(json.result_info) ? json.result_info : null;
		cursor = typeof info?.cursor === "string" ? info.cursor : "";
		done = !cursor || json.result.length === 0;
	} while (!done && Date.now() + PAGE_RESERVE_MS < input.deadline);

	return {
		rows: [{ scope: scope === "all" ? "all" : "one organization", ...total }],
		complete: done && total.roomsUnavailable === 0 && total.otherKeys === 0,
		nextCursor: done
			? null
			: [scope, namespace, cursor].map(encodeURIComponent).join("|"),
		store: null,
	};
}

export const countOldLiveRecords = (input: ProductionReportRunInput) =>
	run(input, false);
export const deleteOldLiveRecords = (input: ProductionReportRunInput) =>
	run(input, true);
