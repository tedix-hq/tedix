import {
	PRODUCTION_REPORT_ROW_LIMIT,
	type ProductionReportRow,
} from "@tedix/api-contract/schemas/production-reports";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { BaseContext } from "../rpc/context";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";

export function cloudflareReportCredentials(env: BaseContext["env"]) {
	const token = (env as { PRODUCTION_REPORT_CF_API_TOKEN?: string })
		.PRODUCTION_REPORT_CF_API_TOKEN;
	const accountId = (env as { CF_ACCOUNT_ID?: string }).CF_ACCOUNT_ID;
	return token && accountId ? { token, accountId } : null;
}

const CF_API = "https://api.cloudflare.com/client/v4";
const CF_OBJECT_PAGE = 10_000;
const CF_TIMEOUT_MS = 4_000;

const CF_NAMESPACE_PAGE_SIZE = 100;
const CF_NAMESPACE_PAGE_LIMIT = 10;

function namespacePageCount(info: unknown, page: number): number | null {
	if (!isRecord(info) || info.page !== page) return null;
	const totalPages = info.total_pages;
	if (
		typeof totalPages === "number" &&
		Number.isSafeInteger(totalPages) &&
		totalPages >= 0
	)
		return Math.max(1, totalPages);

	const perPage = info.per_page ?? CF_NAMESPACE_PAGE_SIZE;
	const totalCount = info.total_count;
	if (
		typeof perPage === "number" &&
		Number.isSafeInteger(perPage) &&
		perPage > 0 &&
		typeof totalCount === "number" &&
		Number.isSafeInteger(totalCount) &&
		totalCount >= 0
	)
		return Math.max(1, Math.ceil(totalCount / perPage));
	return null;
}

async function cloudflareGet(
	credentials: { token: string; accountId: string },
	path: string,
	query: Record<string, string>,
) {
	const url = new URL(
		`${CF_API}/accounts/${encodeURIComponent(credentials.accountId)}${path}`,
	);
	for (const [key, value] of Object.entries(query))
		url.searchParams.set(key, value);
	const response = await fetch(url, {
		headers: { Authorization: `Bearer ${credentials.token}` },
		signal: AbortSignal.timeout(CF_TIMEOUT_MS),
	});
	const json = (await response.json().catch(() => null)) as unknown;
	if (!response.ok || !isRecord(json) || json.success !== true)
		throw new Error(`Cloudflare inventory read failed (${response.status})`);
	return json;
}

export async function runDurableObjectInventory(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const credentials = cloudflareReportCredentials(input.context.env);
	if (!credentials) throw new Error("Cloudflare report token unavailable");
	const cursor = input.cursor ?? "";
	const pageCursor = /^page:(\d+)\|/.exec(cursor);
	let page = Number(pageCursor?.[1] ?? 1);
	if (!Number.isSafeInteger(page) || page < 1)
		throw new Error("Invalid namespace page cursor");
	const [
		legacyNamespaceId = "",
		legacyObjectCursor,
		resumeNamespaceId = "",
		resumeCursor,
	] = cursor.slice(pageCursor?.[0].length ?? 0).split("|", pageCursor ? 4 : 2);
	let namespaceId = resumeNamespaceId;
	let resumeObjectCursor = resumeCursor;
	const rows: ProductionReportRow[] = [];
	const incomplete = (): ProductionReportRun => ({
		rows,
		complete: false,
		nextCursor: `page:${page}|${legacyNamespaceId}|${legacyObjectCursor ?? ""}|${namespaceId}|${resumeObjectCursor ?? ""}`,
		store: null,
	});

	for (let pagesRead = 0; pagesRead < CF_NAMESPACE_PAGE_LIMIT; pagesRead++) {
		if (Date.now() + CF_TIMEOUT_MS >= input.deadline) return incomplete();
		const json = await cloudflareGet(
			credentials,
			"/workers/durable_objects/namespaces",
			{ page: String(page), per_page: String(CF_NAMESPACE_PAGE_SIZE) },
		);
		const pageCount = namespacePageCount(json.result_info, page);
		if (pageCount === null || page > pageCount || !Array.isArray(json.result))
			return incomplete();

		// Older cursors mark a position in the first ten pages sorted together by id.
		const legacyFloor =
			page <= CF_NAMESPACE_PAGE_LIMIT ? legacyNamespaceId : "";
		const namespaces = json.result
			.filter(
				(entry): entry is Record<string, unknown> & { id: string } =>
					isRecord(entry) && typeof entry.id === "string",
			)
			.filter((entry) => entry.id >= legacyFloor && entry.id >= namespaceId)
			.sort((a, b) => a.id.localeCompare(b.id));
		for (const namespace of namespaces) {
			if (rows.length >= PRODUCTION_REPORT_ROW_LIMIT) {
				namespaceId = namespace.id;
				resumeObjectCursor = undefined;
				return incomplete();
			}
			const previousObjectCursor =
				(namespace.id === namespaceId ? resumeObjectCursor : undefined) ||
				(namespace.id === legacyFloor ? legacyObjectCursor : undefined);
			let objectCursor = previousObjectCursor || undefined;
			let objects = 0;
			let withStorage = 0;
			let finished = false;
			while (Date.now() + CF_TIMEOUT_MS < input.deadline) {
				const json = await cloudflareGet(
					credentials,
					`/workers/durable_objects/namespaces/${encodeURIComponent(namespace.id)}/objects`,
					{
						limit: String(CF_OBJECT_PAGE),
						...(objectCursor ? { cursor: objectCursor } : {}),
					},
				);
				const result = Array.isArray(json.result) ? json.result : [];
				objects += result.length;
				withStorage += result.filter(
					(entry) => isRecord(entry) && entry.hasStoredData === true,
				).length;
				const info = isRecord(json.result_info) ? json.result_info : null;
				objectCursor =
					typeof info?.cursor === "string" && info.cursor
						? info.cursor
						: undefined;
				if (!objectCursor || result.length === 0) {
					finished = true;
					break;
				}
			}
			rows.push({
				namespaceId: namespace.id,
				script: typeof namespace.script === "string" ? namespace.script : "",
				className: typeof namespace.class === "string" ? namespace.class : "",
				objects,
				objectsWithStorage: withStorage,
				partial: !finished || Boolean(previousObjectCursor),
			});
			if (!finished) {
				namespaceId = namespace.id;
				resumeObjectCursor = objectCursor;
				return incomplete();
			}
		}

		if (page === pageCount)
			return { rows, complete: true, nextCursor: null, store: null };

		page++;
		namespaceId = "";
		resumeObjectCursor = undefined;
		if (rows.length >= PRODUCTION_REPORT_ROW_LIMIT) break;
	}
	return incomplete();
}
