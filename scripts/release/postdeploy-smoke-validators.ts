import { isRecord } from "@tedix/api-contract/utils/is-record";
import { McpNativeBootstrapSchema } from "../../packages/api-contract/src/schemas/mcp-native-transport.ts";

export interface CheckResult {
	name: string;
	ok: boolean;
	ms: number;
	detail: string;
	failureClass: "product" | "infra" | null;
	/** Set when a billed check was skipped for a reason that is not a release defect. */
	warning?: string;
}

/** The smoke organization's billing state, not a release defect. */
export const CREDIT_LIMIT_CODE = "monthly_credit_limit_reached";

export function formatSmokeError(error: unknown, secret?: string): string {
	const text = error instanceof Error ? error.message : String(error);
	const redacted = secret ? text.replaceAll(secret, "[redacted]") : text;
	return redacted.replace(/\s+/g, " ").slice(0, 500);
}

/** Transport and credential failures cannot justify reverting product code. */
export function failureClass(
	error: unknown,
	checkName = "",
): "product" | "infra" {
	const text = [
		formatSmokeError(error),
		isRecord(error) ? String(error.code ?? "") : "",
		isRecord(error) && error.cause ? formatSmokeError(error.cause) : "",
	].join(" ");
	// Durations, ports and record ids are not HTTP status evidence.
	const status = Number(
		(isRecord(error) ? (error.status ?? error.statusCode) : undefined) ??
			text.match(/\b(?:HTTP|status(?: code)?)\s*[:=]?\s*([45]\d{2})\b/i)?.[1],
	);
	if ([401, 403, 429].includes(status)) return "infra";
	// An explicit 5xx outranks auth or transport words in its message.
	if (status >= 500 && status < 600) return "product";
	if (/unauthorized|forbidden|too many requests/i.test(text)) return "infra";
	if (
		/timeout|timed out|abort|fetch failed|failed to fetch|unable to connect|connection|network|DNS|TLS|certificate|ENOTFOUND|EAI_AGAIN|ECONN|ETIMEDOUT|EHOST|ENET|EPIPE|CERT_|socket/i.test(
			text,
		)
	)
		return "infra";
	return checkName === "workload credential" ? "infra" : "product";
}

/** A healthy surface answers 200 with a JSON object and, if reported, status "ok". */
export function healthProblem(
	status: number,
	body: string,
	expectedSha?: string,
	shaField = "deployedSha",
): string | null {
	if (status !== 200) return `HTTP ${status}`;
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return "health response is not JSON";
	}
	if (!isRecord(parsed)) return "health response is not an object";
	if ("status" in parsed && parsed.status !== "ok")
		return `status ${JSON.stringify(parsed.status)}`;
	if (expectedSha && parsed[shaField] !== expectedSha)
		return `health SHA mismatch: expected ${expectedSha}, got ${parsed[shaField]}`;
	return null;
}

/** get_info must name the organization and expose a usable native catalog. */
export function checkBootstrap(info: unknown, organizationId: string) {
	if (!isRecord(info))
		throw new Error("get_info returned no structured result");
	const bootstrap = McpNativeBootstrapSchema.parse({
		nativeContext: info.nativeContext,
		nativeCatalog: info.nativeCatalog,
	});
	if (!bootstrap.nativeContext) throw new Error("nativeContext is missing");
	if (bootstrap.nativeContext.organizationId !== organizationId)
		throw new Error(
			`nativeContext is for organization ${bootstrap.nativeContext.organizationId}, expected ${organizationId}`,
		);
	const { status, search, describe } = bootstrap.nativeCatalog;
	if (status !== "usable" || !search || !describe)
		throw new Error(`nativeCatalog is ${status}`);
	if (search.endpoint !== "catalog/search")
		throw new Error(`search descriptor endpoint is ${search.endpoint}`);
	if (describe.endpoint !== "catalog/describe")
		throw new Error(`describe descriptor endpoint is ${describe.endpoint}`);
	for (const descriptor of [search, describe]) {
		const freshness = descriptor.schemaFreshness;
		if (
			!freshness.source ||
			!freshness.sourceRef ||
			!freshness.sourceHash ||
			!freshness.syncedAt
		)
			throw new Error(`${descriptor.name} has no schema provenance`);
	}
	return { search: search.name, describe: describe.name };
}

/** Search must return exactly one authorized row for the callable. */
export function checkSearchResult(result: unknown, callable: string) {
	if (!isRecord(result) || !Array.isArray(result.results))
		throw new Error("catalog search returned no results array");
	const rows = result.results.filter(
		(row) => isRecord(row) && row.callable === callable,
	);
	if (rows.length !== 1)
		throw new Error(`catalog search found ${rows.length} rows for ${callable}`);
	const row = rows[0] as Record<string, unknown>;
	if (row.authorized !== true)
		throw new Error(`${callable} is not an authorized row`);
	if (!isRecord(row.native) || typeof row.native.name !== "string")
		throw new Error(`${callable} has no native descriptor`);
	return row.native.name;
}

/** Describe must agree with search and return the input schema. */
export function checkDescribeResult(
	result: unknown,
	callable: string,
	nativeName: string,
) {
	if (!isRecord(result)) throw new Error("catalog describe returned nothing");
	if (result.callable !== callable)
		throw new Error(`catalog describe answered for ${String(result.callable)}`);
	if (result.authorized !== true)
		throw new Error(`${callable} is not authorized in describe`);
	if (!isRecord(result.native) || result.native.name !== nativeName)
		throw new Error("describe and search disagree on the native tool");
	if (!isRecord(result.parameters))
		throw new Error("describe returned no input schema");
}

export function checkWorkList(value: unknown) {
	if (
		!isRecord(value) ||
		!Array.isArray(value.data) ||
		!isRecord(value.pagination) ||
		typeof value.pagination.total !== "number"
	)
		throw new Error("Work list returned an unexpected shape");
	return `${value.data.length} row(s) of ${value.pagination.total}`;
}

export function checkDiscover(value: unknown, callable: string) {
	if (!Array.isArray(value) || value.length === 0)
		throw new Error("discover.search returned no tools");
	for (const [index, row] of value.entries()) {
		if (
			!isRecord(row) ||
			row.callable !== callable ||
			"error" in row ||
			row.authorized === false
		)
			throw new Error(
				`discover.search returned an invalid tool at row ${index + 1}`,
			);
	}
	return `${value.length} tool(s)`;
}
