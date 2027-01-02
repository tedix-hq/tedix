/**
 * One-time: count and compare, then delete, what live document rooms stored
 * before their copies moved to `copy:`. Rooms are asked one listing page at a
 * time and wake only for that. An unsaved copy is compared here with every
 * saved version of its file, by hash, and only counts leave the service. The
 * delete removes saved copies, copies identical to a saved version and old
 * recovery records, one room after another; the room checks each copy again.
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
import {
	findOutputOwner,
	listOrganizationOutputIds,
} from "@tedix/db/queries/old-live-records-report";
import {
	durableObjectIdFromString,
	durableObjectNamespace,
} from "@tedix/worker-kit/durable-objects";
import { readOutputRevisionStorage } from "./os-output-revision-body-store";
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
import { getWorkspaceOutputRuntime } from "./workspace-output-storage-runtime";

const LIST_PAGE = 50;
const PARALLEL = 10;
const ROOM_TIMEOUT_MS = 5_000;
/** Time a group of rooms needs at most in practice. */
const GROUP_RESERVE_MS = 6_000;
const HISTORY_PAGE = 200;

type Comparison = "identical" | "different" | "fileGone" | "couldNotCompare";

/** Whether `hash` is the file's current content or one of its saved versions. */
async function compareWithSaved(
	input: ProductionReportRunInput,
	outputId: string,
	hash: string,
): Promise<Comparison> {
	const owner = await findOutputOwner(input.context.db, outputId);
	if (!owner) return "fileGone";
	const store = getWorkspaceOutputRuntime();
	const file = await store.outputQuery(owner, {
		op: "get",
		outputId,
		hideRemovedFile: true,
	});
	if (!file) return "fileGone";
	const { documentHash } = await import("@tedix/document-model/old-copy-hash");
	const seen = new Set<string>();
	let unread = false;
	let beforeRevision: number | undefined;
	for (;;) {
		const page = await store.outputQuery(owner, {
			op: "history",
			outputId,
			options: {
				limit: HISTORY_PAGE,
				...(beforeRevision ? { beforeRevision } : {}),
			},
		});
		for (const version of page) {
			beforeRevision = version.revision;
			if (version.contentSha256 && seen.has(version.contentSha256)) continue;
			try {
				const row = await store.outputQuery(owner, {
					op: "revision",
					revisionId: version.id,
				});
				if (!row) throw new Error("Revision unavailable");
				const stored = await readOutputRevisionStorage(
					row,
					input.context.env.R2_BUCKET,
				);
				const body: unknown = JSON.parse(stored.content ?? "");
				if (isRecord(body) && body.kind === "document")
					for (const text of [body.richText, body.suggested])
						if (isRecord(text) && (await documentHash(text.content)) === hash)
							return "identical";
				if (version.contentSha256) seen.add(version.contentSha256);
			} catch {
				unread = true;
			}
		}
		if (page.length < HISTORY_PAGE) break;
	}
	return unread || beforeRevision === undefined
		? "couldNotCompare"
		: "different";
}

async function run(
	input: ProductionReportRunInput,
	remove: boolean,
): Promise<ProductionReportRun> {
	const { env } = input.context;
	const credentials = cloudflareReportCredentials(env);
	if (!credentials) throw new Error("Cloudflare report token unavailable");
	const [scope = "", namespaceId = "", listCursor = "", offset = "0"] = (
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
		savedCopies: 0,
		unsavedOldCopies: 0,
		unreadableCopies: 0,
		identical: 0,
		different: 0,
		fileGone: 0,
		couldNotCompare: 0,
		otherKeys: 0,
		deletedKeys: 0,
		deletedCopies: 0,
		deletedUnsavedCopies: 0,
	};
	const visit = async (id: string) => {
		try {
			const found = await ask(id, { outputIds });
			const identical: Record<string, string[]> = {};
			for (const { outputId, hash } of found.unsaved) {
				const result: Comparison = hash
					? await compareWithSaved(input, outputId, hash).catch(
							() => "couldNotCompare" as const,
						)
					: "couldNotCompare";
				total[result]++;
				if (hash && result === "identical")
					(identical[outputId] ??= []).push(hash);
			}
			total.rooms++;
			if (found.recoveryRecords + found.oldCopyKeys + found.otherKeys > 0)
				total.roomsWithRecords++;
			total.recoveryRecords += found.recoveryRecords;
			total.oldCopies += found.oldCopies;
			total.oldCopyKeys += found.oldCopyKeys;
			total.savedCopies += found.savedCopies;
			total.unsavedOldCopies += found.unsavedOldCopies;
			total.unreadableCopies += found.unreadableCopies;
			total.otherKeys += found.otherKeys;
			if (!remove) return;
			let more = found.recoveryRecords + found.oldCopyKeys > 0;
			while (more) {
				const done = await ask(id, { delete: true, outputIds, identical });
				total.deletedKeys += done.deletedKeys;
				total.deletedCopies += done.deletedCopies;
				total.deletedUnsavedCopies += done.deletedUnsavedCopies;
				more = done.more && Date.now() < input.deadline;
				// A room left unfinished counts as not done; run the delete again.
				if (done.more && !more) total.roomsUnavailable++;
			}
		} catch {
			total.roomsUnavailable++;
		}
	};

	let cursor = listCursor;
	let at = Number(offset) || 0;
	let done = false;
	let asked = false;
	const outOfTime = () =>
		asked && Date.now() + GROUP_RESERVE_MS > input.deadline;
	while (!done && !outOfTime()) {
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
		while (at < ids.length && !outOfTime()) {
			await Promise.all(ids.slice(at, at + parallel).map(visit));
			at += parallel;
			asked = true;
		}
		// Comparisons took the time: the next call goes on inside this page.
		if (at < ids.length) break;
		const info = isRecord(json.result_info) ? json.result_info : null;
		cursor = typeof info?.cursor === "string" ? info.cursor : "";
		at = 0;
		done = !cursor || json.result.length === 0;
	}

	return {
		rows: [{ scope: scope === "all" ? "all" : "one organization", ...total }],
		complete: done && total.roomsUnavailable === 0 && total.otherKeys === 0,
		nextCursor: done
			? null
			: [scope, namespace, cursor, String(at)]
					.map(encodeURIComponent)
					.join("|"),
		store: null,
	};
}

export const countOldLiveRecords = (input: ProductionReportRunInput) =>
	run(input, false);
export const deleteSavedOldLiveRecords = (input: ProductionReportRunInput) =>
	run(input, true);
