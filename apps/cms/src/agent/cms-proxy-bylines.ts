import { contentListQuery } from "emdash/api/schemas";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { contentListQueryParams } from "./cms-proxy-rest-query";
import { executeCmsRestRequest } from "./cms-proxy-rest-request";
import type {
	AuthHeaderCandidate,
	RestCallResult,
} from "./cms-proxy-rest-types";
import {
	apiData,
	firstString,
	hasOwn,
	restResultToToolResult,
	type ToolResult,
} from "./cms-proxy-runtime";

function restFailureText(result: RestCallResult): string {
	return result.ok ? "" : result.text;
}

function shouldFallbackContentAuthors(result: RestCallResult): boolean {
	if (result.ok) return false;
	if (result.status === 404) return true;
	const text = restFailureText(result);
	return (
		result.status >= 500 &&
		(text.includes('"code":"NOT_CONFIGURED"') ||
			text.includes("EmDash is not initialized"))
	);
}

function contentItemsFromListResult(
	value: unknown,
): Array<Record<string, unknown>> {
	const record = asRecord(value);
	const data = asRecord(record?.data);
	const candidates = [data?.items, record?.items];
	for (const candidate of candidates) {
		if (Array.isArray(candidate)) {
			return candidate.filter(
				(item): item is Record<string, unknown> =>
					item !== null && typeof item === "object" && !Array.isArray(item),
			);
		}
	}
	return [];
}

function bylineRecordsFromItem(
	item: Record<string, unknown>,
): Array<Record<string, unknown>> {
	const records: Array<Record<string, unknown>> = [];
	const direct = item.byline;
	if (direct && typeof direct === "object" && !Array.isArray(direct)) {
		records.push(direct as Record<string, unknown>);
	}

	const bylines = item.bylines;
	if (Array.isArray(bylines)) {
		for (const credit of bylines) {
			if (!credit || typeof credit !== "object" || Array.isArray(credit))
				continue;
			const creditRecord = credit as Record<string, unknown>;
			const nested = creditRecord.byline;
			if (nested && typeof nested === "object" && !Array.isArray(nested)) {
				records.push(nested as Record<string, unknown>);
			}
		}
	}
	return records;
}

function bylineRecordFromItem(
	item: Record<string, unknown>,
): Record<string, unknown> | null {
	return bylineRecordsFromItem(item)[0] ?? null;
}

function bylineAvatarUrl(
	byline: Record<string, unknown> | null,
): string | null {
	if (!byline) return null;
	const direct = firstString(byline.avatarUrl, byline.image);
	if (direct) return direct;
	const storageKey = firstString(byline.avatarStorageKey);
	if (storageKey) return `/_emdash/api/media/file/${storageKey}`;
	const mediaId = firstString(byline.avatarMediaId);
	if (mediaId) return `/_emdash/api/media/file/${mediaId}`;
	return null;
}

function applyAuthorFallbackMetadata(
	target: Record<string, unknown>,
	byline: Record<string, unknown> | null,
): void {
	if (!byline) return;
	const name = firstString(
		byline.displayName,
		byline.name,
		byline.title,
		byline.slug,
	);
	if (name && !target.name) target.name = name;

	const email = firstString(byline.email);
	if (email && !target.email) target.email = email;

	const avatarUrl = bylineAvatarUrl(byline);
	if (avatarUrl && !target.avatarUrl) target.avatarUrl = avatarUrl;
}

function authorFallbackItems(
	items: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
	const authors = new Map<string, Record<string, unknown>>();
	for (const item of items) {
		const byline = bylineRecordFromItem(item);
		const authorId = typeof item.authorId === "string" ? item.authorId : "";
		if (authorId) {
			const existing = authors.get(authorId);
			if (existing) {
				applyAuthorFallbackMetadata(existing, byline);
				continue;
			}
			const next = {
				id: authorId,
				name: null,
				email: null,
				avatarUrl: null,
				filterableByAuthorId: true,
				filterableBylineId: false,
				source: "content_list_authorId_fallback",
			};
			applyAuthorFallbackMetadata(next, byline);
			authors.set(authorId, next);
			continue;
		}

		const bylineId = firstString(byline?.id, byline?.translationGroup);
		if (!bylineId || authors.has(bylineId)) continue;
		const next = {
			id: bylineId,
			name: null,
			email: null,
			avatarUrl: null,
			filterableByAuthorId: false,
			filterableBylineId: true,
			bylineId,
			source: "content_list_byline_fallback",
		};
		applyAuthorFallbackMetadata(next, byline);
		authors.set(bylineId, next);
	}
	return [...authors.values()];
}

function requestedBylineIds(args: Record<string, unknown>): string[] {
	const values = [
		typeof args.bylineId === "string" ? args.bylineId : null,
		...(Array.isArray(args.bylineIds) ? args.bylineIds : []),
	];
	return Array.from(
		new Set(
			values
				.map((value) => (typeof value === "string" ? value.trim() : ""))
				.filter((value) => value.length > 0),
		),
	);
}

export async function callCmsListContentBylineEntries(
	authCandidates: AuthHeaderCandidate[],
	doFetch: (url: string, init: RequestInit) => Promise<Response>,
	baseUrl: string,
	args: Record<string, unknown>,
): Promise<ToolResult> {
	const collection = String(args.collection ?? "");
	if (!collection) {
		return {
			content: [{ type: "text", text: "[CMS_ERROR] collection is required" }],
			isError: true,
		};
	}

	const bylineIds = requestedBylineIds(args);
	if (bylineIds.length === 0) {
		return {
			content: [
				{
					type: "text",
					text: "[CMS_ERROR] bylineId or bylineIds[] is required",
				},
			],
			isError: true,
		};
	}

	const filter = contentListQuery.safeParse({ bylines: bylineIds.join(",") });
	if (!filter.success || filter.data.bylinesNone)
		return {
			content: [
				{
					type: "text",
					text: "[CMS_ERROR] Invalid native byline filter; select at most 25 byline IDs",
				},
			],
			isError: true,
		};

	// Native filtering compares translation groups stored in the credit junction.
	// Resolve translated row IDs with the native byline read; a missing row may
	// already be a group, so pass it through. All other failures remain errors.
	const groups: string[] = [];
	for (const id of bylineIds) {
		const path = `/admin/bylines/${encodeURIComponent(id)}`;
		const result = await executeCmsRestRequest(
			authCandidates,
			doFetch,
			"GET",
			`${baseUrl}${path}`,
			undefined,
		);
		if (!result.ok && result.status !== 404)
			return restResultToToolResult("GET", path, result);
		const row = result.ok ? asRecord(asRecord(result.json)?.data) : null;
		groups.push(firstString(row?.translationGroup) ?? id);
	}
	const path = `/content/${collection}`;
	const url = new URL(`${baseUrl}${path}`);
	const query = contentListQueryParams(args);
	query.bylines = [...new Set(groups)].join(",");
	if (args.includeInferredBylines === true) query.includeInferredBylines = "1";
	for (const [key, value] of Object.entries(query))
		url.searchParams.set(key, value);
	const result = await executeCmsRestRequest(
		authCandidates,
		doFetch,
		"GET",
		url.toString(),
		undefined,
	);
	return restResultToToolResult("GET", path, result);
}

export async function callCmsListContentAuthors(
	authCandidates: AuthHeaderCandidate[],
	doFetch: (url: string, init: RequestInit) => Promise<Response>,
	baseUrl: string,
	args: Record<string, unknown>,
): Promise<ToolResult> {
	const collection = String(args.collection ?? "");
	if (!collection) {
		return {
			content: [{ type: "text", text: "[CMS_ERROR] collection is required" }],
			isError: true,
		};
	}

	const nativePath = `/content/${collection}/authors`;
	const native = await executeCmsRestRequest(
		authCandidates,
		doFetch,
		"GET",
		`${baseUrl}${nativePath}`,
		undefined,
	);
	if (native.ok || !shouldFallbackContentAuthors(native)) {
		return restResultToToolResult("GET", nativePath, native);
	}

	const fallbackPath = `/content/${collection}`;
	const fallbackUrl = new URL(`${baseUrl}${fallbackPath}`);
	fallbackUrl.searchParams.set("limit", "100");
	fallbackUrl.searchParams.set("orderBy", "updatedAt");
	fallbackUrl.searchParams.set("order", "desc");
	const fallback = await executeCmsRestRequest(
		authCandidates,
		doFetch,
		"GET",
		fallbackUrl.toString(),
		undefined,
	);
	if (!fallback.ok)
		return restResultToToolResult("GET", fallbackPath, fallback);

	const items = authorFallbackItems(contentItemsFromListResult(fallback.json));
	return {
		content: [
			{
				type: "text",
				text: JSON.stringify(
					{
						data: {
							items,
							_tedix: {
								source: "content_list_authorId_fallback",
								nativeStatus: native.status,
							},
						},
					},
					null,
					2,
				),
			},
		],
		structuredContent: {
			data: {
				items,
				_tedix: {
					source: "content_list_authorId_fallback",
					nativeStatus: native.status,
				},
			},
		},
	} as ToolResult;
}

export async function callCmsBylineUpdateWithMerge(
	authCandidates: AuthHeaderCandidate[],
	doFetch: (url: string, init: RequestInit) => Promise<Response>,
	baseUrl: string,
	args: Record<string, unknown>,
): Promise<ToolResult> {
	const id = typeof args.id === "string" ? args.id : "";
	if (!id) {
		return {
			content: [{ type: "text", text: "[CMS_ERROR] id is required" }],
			isError: true,
		};
	}

	const path = `/admin/bylines/${id}`;
	const current = await executeCmsRestRequest(
		authCandidates,
		doFetch,
		"GET",
		`${baseUrl}${path}`,
		undefined,
	);
	if (!current.ok) return restResultToToolResult("GET", path, current);

	const existing = apiData(current.json);
	if (!existing) {
		return {
			content: [
				{ type: "text", text: "[CMS_ERROR] Could not read existing byline" },
			],
			isError: true,
		};
	}

	const body = {
		slug: hasOwn(args, "slug") ? args.slug : existing.slug,
		displayName: hasOwn(args, "displayName")
			? args.displayName
			: existing.displayName,
		bio: hasOwn(args, "bio") ? args.bio : existing.bio,
		avatarMediaId: hasOwn(args, "avatarMediaId")
			? args.avatarMediaId
			: existing.avatarMediaId,
		websiteUrl: hasOwn(args, "websiteUrl")
			? args.websiteUrl
			: existing.websiteUrl,
		userId: hasOwn(args, "userId") ? args.userId : existing.userId,
		isGuest: hasOwn(args, "isGuest") ? args.isGuest : existing.isGuest,
		...(hasOwn(args, "customFields")
			? { customFields: args.customFields }
			: {}),
	};

	const updated = await executeCmsRestRequest(
		authCandidates,
		doFetch,
		"PUT",
		`${baseUrl}${path}`,
		body,
	);
	return restResultToToolResult("PUT", path, updated);
}
