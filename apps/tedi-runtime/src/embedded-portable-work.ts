import { isInternalWorkPurposeContext } from "@tedix/api-contract/schemas/work-purpose-context";

export const EMBEDDED_WORK_LIST_CALLABLE = "work.list_work_items";

interface RawEmbeddedWorkItem {
	id?: unknown;
	title?: unknown;
	description?: unknown;
	disposition?: unknown;
	accountableOwnerId?: unknown;
	stewardId?: unknown;
	priority?: unknown;
	updatedAt?: unknown;
	createdAt?: unknown;
	metadata?: unknown;
	provenance?: unknown;
	sourceSessionKey?: unknown;
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/**
 * Find the data rows inside either a direct oRPC result or an MCP content
 * envelope. The gateway legitimately returns both shapes depending on the
 * selected transport; the projection must fail closed for every other shape.
 */
export function embeddedPortableRows(value: unknown, depth = 0): unknown[] {
	if (typeof value === "string" && depth <= 8) {
		try {
			return embeddedPortableRows(JSON.parse(value), depth + 1);
		} catch {
			return [];
		}
	}
	if (Array.isArray(value)) {
		let sawTextEnvelope = false;
		for (const item of value) {
			if (record(item).type === "text") {
				sawTextEnvelope = true;
				const rows = embeddedPortableRows(record(item).text, depth + 1);
				if (rows.length) return rows;
			}
		}
		return sawTextEnvelope ? [] : value;
	}
	if (!value || typeof value !== "object" || depth > 8) return [];
	const object = record(value);
	if (Array.isArray(object.data)) return object.data;
	for (const key of [
		"result",
		"value",
		"structuredContent",
		"output",
		"content",
	]) {
		const rows = embeddedPortableRows(object[key], depth + 1);
		if (rows.length) return rows;
	}
	return [];
}

/** Internal execution records are private unless explicitly projected. */
export function isEmbeddedCustomerVisibleWorkItem(
	item: RawEmbeddedWorkItem,
): boolean {
	const metadata = record(item.metadata);
	if (metadata.customerVisible === true) return true;
	if (metadata.customerVisible === false) return false;

	const provenance = record(item.provenance);
	if (provenance.source === "kernelRuntime.directDelegation") return false;
	if (metadata.agentHarness || metadata.agentSession || metadata.homeRunId)
		return false;
	if (String(item.sourceSessionKey || "").startsWith("agent:")) return false;
	if (isInternalWorkPurposeContext(metadata.purposeContext)) return false;
	return !String(item.title || "")
		.trimStart()
		.startsWith("[[tedix-context");
}

/**
 * The only Work Item fields an embedded browser may receive. In particular,
 * provenance, source-session keys, execution metadata, acceptance contracts,
 * and internal actor ids never cross this server boundary.
 */
export function projectEmbeddedCustomerWorkItem(item: RawEmbeddedWorkItem) {
	const metadata = record(item.metadata);
	return {
		id: String(item.id || ""),
		title: String(item.title || ""),
		description: typeof item.description === "string" ? item.description : "",
		disposition:
			typeof item.disposition === "string" ? item.disposition : "proposed",
		accountableOwnerId:
			typeof item.accountableOwnerId === "string"
				? item.accountableOwnerId
				: null,
		stewardId: typeof item.stewardId === "string" ? item.stewardId : null,
		priority: typeof item.priority === "string" ? item.priority : "normal",
		updatedAt:
			typeof item.updatedAt === "string"
				? item.updatedAt
				: typeof item.createdAt === "string"
					? item.createdAt
					: null,
		createdAt: typeof item.createdAt === "string" ? item.createdAt : null,
		metadata:
			typeof metadata.hostDeepLink === "string"
				? { hostDeepLink: metadata.hostDeepLink }
				: {},
	};
}

export function projectEmbeddedCustomerWorkResult(value: unknown): {
	data: ReturnType<typeof projectEmbeddedCustomerWorkItem>[];
	pagination: { total: number; hasMore: boolean };
} {
	const data = embeddedPortableRows(value)
		.filter((item) => isEmbeddedCustomerVisibleWorkItem(record(item)))
		.map((item) => projectEmbeddedCustomerWorkItem(record(item)));
	return {
		data,
		pagination: { total: data.length, hasMore: false },
	};
}

const EMBEDDED_WORK_RAW_PAGE_SIZE = 25;
const EMBEDDED_WORK_MAX_SCAN = 100;
const CUSTOMER_WORK_FIELDS = [
	"id",
	"title",
	"description",
	"disposition",
	"accountableOwnerId",
	"stewardId",
	"priority",
	"updatedAt",
	"createdAt",
	"metadata",
	"provenance",
	"sourceSessionKey",
].map((field) => `data.${field}`);

/** Translate browser paging into a bounded page over visible rows, not raw rows. */
export async function listEmbeddedCustomerWork(input: {
	args: Record<string, unknown>;
	execute: (
		callable: string,
		args: Record<string, unknown>,
	) => Promise<unknown>;
}): Promise<ReturnType<typeof projectEmbeddedCustomerWorkResult>> {
	const requestedLimit = Math.min(
		Math.max(Math.trunc(Number(input.args.limit) || 20), 1),
		20,
	);
	const requestedOffset = Math.max(
		Math.trunc(Number(input.args.offset) || 0),
		0,
	);
	const target = requestedOffset + requestedLimit + 1;
	const visible: ReturnType<typeof projectEmbeddedCustomerWorkItem>[] = [];
	let rawOffset = 0;
	let rawExhausted = false;
	const { limit: _limit, offset: _offset, ...filters } = input.args;

	while (
		rawOffset < EMBEDDED_WORK_MAX_SCAN &&
		visible.length < target &&
		!rawExhausted
	) {
		const raw = await input.execute(EMBEDDED_WORK_LIST_CALLABLE, {
			...filters,
			_fields: CUSTOMER_WORK_FIELDS,
			limit: EMBEDDED_WORK_RAW_PAGE_SIZE,
			offset: rawOffset,
		});
		const rows = embeddedPortableRows(raw);
		visible.push(
			...rows
				.filter((item) => isEmbeddedCustomerVisibleWorkItem(record(item)))
				.map((item) => projectEmbeddedCustomerWorkItem(record(item))),
		);
		rawExhausted = rows.length < EMBEDDED_WORK_RAW_PAGE_SIZE;
		rawOffset += rows.length;
		if (rows.length === 0) rawExhausted = true;
	}

	return {
		data: visible.slice(requestedOffset, requestedOffset + requestedLimit),
		pagination: {
			total: visible.length,
			hasMore: visible.length > requestedOffset + requestedLimit,
		},
	};
}

export async function requireEmbeddedCustomerWorkItem(input: {
	execute: (
		callable: string,
		args: Record<string, unknown>,
	) => Promise<unknown>;
	authority: { allowedCallables: readonly string[] };
	id: string;
}): Promise<ReturnType<typeof projectEmbeddedCustomerWorkItem>> {
	if (!input.authority.allowedCallables.includes(EMBEDDED_WORK_LIST_CALLABLE)) {
		throw new Error("Embedded Work visibility check is not admitted");
	}
	const result = projectEmbeddedCustomerWorkResult(
		await input.execute(EMBEDDED_WORK_LIST_CALLABLE, {
			idPrefix: input.id,
			_fields: CUSTOMER_WORK_FIELDS,
			limit: 1,
		}),
	);
	const item = result.data.find((candidate) => candidate.id === input.id);
	if (!item) throw new Error("Work Item is not customer-visible");
	return item;
}
