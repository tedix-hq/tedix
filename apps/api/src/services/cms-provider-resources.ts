import { cmsSiteHeaders } from "@tedix/worker-kit/request-auth";
import { SiteThemeCandidateSchema } from "@tedix/api-contract/schemas/site-theme-candidate";
import type {
	BillingReadPosition,
	BillingReadSlice,
} from "@tedix/api-contract/utils/billing-read-counts";
import { asRecord, isRecord } from "@tedix/api-contract/utils/is-record";
import * as z from "zod";
export type CmsProviderResourceState = "present" | "missing" | "unknown";

export interface CmsProviderResourceInspection {
	identifier: string;
	state: CmsProviderResourceState;
	error?: string;
}

export interface CmsProviderResources {
	themeCandidates?: z.infer<typeof SiteThemeCandidateSchema>[];
	durableObject: CmsProviderResourceInspection;
	theme: CmsProviderResourceInspection;
}

type CmsResourceEnv = Pick<CloudflareEnv, "CMS" | "PLATFORM_SERVICE_TOKEN">;

/** Provider readback remains separate from the CMS site row and fails open to unknown. */
export async function inspectCmsProviderResources(
	env: CmsResourceEnv,
	slug: string,
	includeThemeCandidates = false,
): Promise<CmsProviderResources> {
	const unknown = (
		identifier: string,
		error: string,
	): CmsProviderResourceInspection => ({
		identifier,
		state: "unknown",
		error,
	});
	try {
		const url = new URL(
			`https://cms.internal/api/internal/deployments/${encodeURIComponent(slug)}/resources`,
		);
		if (includeThemeCandidates)
			url.searchParams.set("includeThemeCandidates", "1");
		const response = await env.CMS.fetch(
			new Request(url, {
				headers: {
					Authorization: `Bearer ${env.PLATFORM_SERVICE_TOKEN}`,
					...cmsSiteHeaders(slug),
				},
			}),
		);
		const body = await response.json().catch(() => null);
		const data = (
			body !== null && typeof body === "object" && !Array.isArray(body)
				? body
				: {}
		) as {
			success?: boolean;
			themeCandidates?: unknown;
			durableObject?: CmsProviderResourceInspection;
			theme?: CmsProviderResourceInspection;
			error?: string;
		};
		if (!response.ok || !data.success) {
			const error =
				data.error ?? `CMS resource service returned ${response.status}`;
			return {
				durableObject: unknown(`EmDashDB:${slug}`, error),
				theme: unknown(`cms-theme-${slug}`, error),
			};
		}
		const valid = (
			resource: CmsProviderResourceInspection | undefined,
			identifier: string,
		) =>
			resource &&
			["present", "missing", "unknown"].includes(resource.state) &&
			resource.identifier === identifier
				? resource
				: unknown(
						identifier,
						"CMS resource service returned an invalid status",
					);
		const candidates = SiteThemeCandidateSchema.array().safeParse(
			data.themeCandidates,
		);
		return {
			...(candidates.success ? { themeCandidates: candidates.data } : {}),
			durableObject: valid(data.durableObject, `EmDashDB:${slug}`),
			theme: valid(data.theme, `cms-theme-${slug}`),
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			durableObject: unknown(`EmDashDB:${slug}`, message),
			theme: unknown(`cms-theme-${slug}`, message),
		};
	}
}

export interface CmsDeletedDataRecovery {
	restoredTo: string;
	storageState: "present" | "missing";
}

async function readCmsRuntimeReply(response: Response) {
	const data = asRecord(await response.json().catch(() => null));
	if (!response.ok || data?.ok !== true)
		throw cmsRuntimeError(response, data?.error);
	return data;
}

function cmsRuntimeError(response: Response, error: unknown) {
	return new Error(
		typeof error === "string"
			? error
			: `CMS runtime returned ${response.status}`,
	);
}

function isTableCounts(value: unknown): value is Record<string, number> {
	return isRecord(value) && Object.values(value).every(Number.isFinite);
}

/** Ask the CMS runtime to rewind a deprovisioned site's emptied database. */
export async function recoverDeletedCmsData(
	env: CmsResourceEnv,
	slug: string,
): Promise<CmsDeletedDataRecovery> {
	const response = await env.CMS.fetch(
		new Request(
			`https://cms.internal/api/internal/deployments/${encodeURIComponent(slug)}/recover-deleted`,
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${env.PLATFORM_SERVICE_TOKEN}`,
					...cmsSiteHeaders(slug),
				},
			},
		),
	);
	const data = await readCmsRuntimeReply(response);
	if (
		typeof data.restoredTo !== "string" ||
		!data.restoredTo ||
		(data.storageState !== "present" && data.storageState !== "missing")
	)
		throw cmsRuntimeError(response, data.error);
	return { restoredTo: data.restoredTo, storageState: data.storageState };
}

/** Read content tables from a site's storage: table counts, or a page of rows. */
export async function readCmsContentRows(
	env: CmsResourceEnv,
	slug: string,
	page?: { table: string; offset: number; limit: number },
): Promise<{
	tables?: Record<string, number>;
	rows?: Record<string, unknown>[];
}> {
	const url = new URL(
		`https://cms.internal/api/internal/deployments/${encodeURIComponent(slug)}/content-rows`,
	);
	if (page) {
		url.searchParams.set("table", page.table);
		url.searchParams.set("offset", String(page.offset));
		url.searchParams.set("limit", String(page.limit));
	}
	const response = await env.CMS.fetch(
		new Request(url, {
			headers: {
				Authorization: `Bearer ${env.PLATFORM_SERVICE_TOKEN}`,
				...cmsSiteHeaders(slug),
			},
		}),
	);
	const data = await readCmsRuntimeReply(response);
	const { tables, rows } = data;
	if (
		((!page || tables !== undefined) && !isTableCounts(tables)) ||
		((page || rows !== undefined) &&
			!(Array.isArray(rows) && rows.every(isRecord)))
	)
		throw cmsRuntimeError(response, data.error);
	return { tables, rows };
}

const BillingReadSliceSchema = z.object({
	counts: z.array(
		z.object({
			table: z.string(),
			rows: z.int(),
			withFigure: z.int(),
			quoting: z.int(),
			failed: z.literal(true).optional(),
		}),
	),
	next: z.object({ table: z.string(), after: z.string() }).optional(),
});

/** Rows of a site that name a billing read, counted inside its own store. */
export async function countCmsBillingReads(
	env: CmsResourceEnv,
	slug: string,
	from?: BillingReadPosition,
): Promise<BillingReadSlice> {
	const url = new URL(
		`https://cms.internal/api/internal/deployments/${encodeURIComponent(slug)}/content-rows`,
	);
	url.searchParams.set("count", "billing-reads");
	if (from) url.searchParams.set("from", JSON.stringify(from));
	const response = await env.CMS.fetch(
		new Request(url, {
			headers: {
				Authorization: `Bearer ${env.PLATFORM_SERVICE_TOKEN}`,
				...cmsSiteHeaders(slug),
			},
		}),
	);
	return BillingReadSliceSchema.parse(await readCmsRuntimeReply(response));
}
