import type { TediRuntimeEventRow } from "@tedix/db/queries/kernel-runtime-events/tedi-reads";
import {
	isToolErrorString,
	structuredResultValue,
} from "./child-run-event-result";
import { nonNullRecord } from "./runtime-shared";

/** Keep delegated MCP UI state small enough for one durable Home event row. */
const DELEGATED_WIDGET_RESULT_BYTE_CAP = 24_000;
const DELEGATED_WIDGET_VALUE_DEPTH_CAP = 8;
const DELEGATED_WIDGET_COLLECTION_CAP = 100;
const DELEGATED_WIDGET_STRING_CAP = 4_096;
const MAX_DELEGATED_WIDGETS = 3;
const MCP_APP_SLUG_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
const SENSITIVE_RESULT_KEYS = new Set([
	"api_key",
	"apikey",
	"authorization",
	"bearer",
	"cookie",
	"credential",
	"credentials",
	"password",
	"refresh_token",
	"secret",
	"set-cookie",
	"token",
	"access_token",
]);

export type DelegatedWidgetProjection = {
	resourceUri: string;
	toolInput?: Record<string, unknown>;
	toolResult?: Record<string, unknown>;
	/**
	 * The app whose tool actually produced this result, derived from the tool
	 * NAME on the `tool.completed` event — never from the payload, which is the
	 * untrusted side. A result can declare any `ui://widgets/mcp-app/<slug>/…`
	 * it likes; `widgetTargetFromResourceUri` validates the URI's SHAPE and puts
	 * no constraint on which slug appears, so without this the transcript would
	 * render app B's UI inside a turn where only app A ran. Renderers compare
	 * the two and refuse a mismatch.
	 *
	 * Absent when the tool name is missing or carries no namespace — in that
	 * case provenance is UNKNOWN and must not be fabricated.
	 */
	producedByAppSlug?: string;
};

function validatedMcpAppResourceUri(value: unknown): string | null {
	if (typeof value !== "string" || value.trim() === "") return null;
	const resourceUri = value.trim();
	let parsed: URL;
	try {
		parsed = new URL(resourceUri);
	} catch {
		return null;
	}
	const [namespace, appSlug, ...resourcePath] = parsed.pathname
		.split("/")
		.filter(Boolean);
	if (
		parsed.protocol !== "ui:" ||
		parsed.hostname !== "widgets" ||
		parsed.username !== "" ||
		parsed.password !== "" ||
		parsed.port !== "" ||
		namespace !== "mcp-app" ||
		!appSlug ||
		!MCP_APP_SLUG_PATTERN.test(appSlug) ||
		resourcePath.length === 0
	) {
		return null;
	}
	return resourceUri;
}

function sanitizedDelegatedWidgetValue(value: unknown, depth = 0): unknown {
	if (depth > DELEGATED_WIDGET_VALUE_DEPTH_CAP) return undefined;
	if (
		value === null ||
		typeof value === "boolean" ||
		typeof value === "number"
	) {
		return value;
	}
	if (typeof value === "string") {
		return value.length > DELEGATED_WIDGET_STRING_CAP
			? value.slice(0, DELEGATED_WIDGET_STRING_CAP)
			: value;
	}
	if (Array.isArray(value)) {
		return value
			.slice(0, DELEGATED_WIDGET_COLLECTION_CAP)
			.map((item) => sanitizedDelegatedWidgetValue(item, depth + 1))
			.filter((item) => item !== undefined);
	}
	const record = nonNullRecord(value);
	if (!record) return undefined;
	const result: Record<string, unknown> = {};
	for (const [key, nested] of Object.entries(record).slice(
		0,
		DELEGATED_WIDGET_COLLECTION_CAP,
	)) {
		const normalizedKey = key.toLowerCase();
		if (
			SENSITIVE_RESULT_KEYS.has(normalizedKey) ||
			(normalizedKey.endsWith("token") && normalizedKey !== "tokenscope")
		) {
			continue;
		}
		const sanitized = sanitizedDelegatedWidgetValue(nested, depth + 1);
		if (sanitized !== undefined) result[key] = sanitized;
	}
	return result;
}

function boundedDelegatedWidgetRecord(
	value: unknown,
): Record<string, unknown> | undefined {
	const sanitized = sanitizedDelegatedWidgetValue(value);
	const record = nonNullRecord(sanitized);
	if (!record) return undefined;
	try {
		return new TextEncoder().encode(JSON.stringify(record)).byteLength <=
			DELEGATED_WIDGET_RESULT_BYTE_CAP
			? record
			: undefined;
	} catch {
		return undefined;
	}
}

function widgetResourceUriFromRecord(
	record: Record<string, unknown>,
): string | null {
	return validatedMcpAppResourceUri(
		nonNullRecord(nonNullRecord(record._meta)?.ui)?.resourceUri,
	);
}

/**
 * Project only validated MCP UI targets and their bounded initial result from
 * delegated child tool events. Arbitrary child metadata never crosses into the
 * durable Home transcript.
 */
export function delegatedWidgetProjectionFromEvents(
	rows: TediRuntimeEventRow[],
): DelegatedWidgetProjection[] {
	const widgets: DelegatedWidgetProjection[] = [];
	const seenUris = new Set<string>();

	const visit = (
		value: unknown,
		toolInput: Record<string, unknown> | undefined,
		producedByAppSlug: string | undefined,
		depth = 0,
	): void => {
		if (
			depth > DELEGATED_WIDGET_VALUE_DEPTH_CAP ||
			widgets.length >= MAX_DELEGATED_WIDGETS
		) {
			return;
		}
		if (Array.isArray(value)) {
			for (const item of value)
				visit(item, toolInput, producedByAppSlug, depth + 1);
			return;
		}
		const record = nonNullRecord(value);
		if (!record) return;
		const resourceUri = widgetResourceUriFromRecord(record);
		if (resourceUri) {
			if (!seenUris.has(resourceUri)) {
				seenUris.add(resourceUri);
				const toolResult = boundedDelegatedWidgetRecord(record);
				widgets.push({
					resourceUri,
					...(toolInput ? { toolInput } : {}),
					...(toolResult ? { toolResult } : {}),
					...(producedByAppSlug ? { producedByAppSlug } : {}),
				});
			}
			return;
		}
		for (const nested of Object.values(record)) {
			visit(nested, toolInput, producedByAppSlug, depth + 1);
		}
	};

	for (const row of rows) {
		if (row.kind !== "tool.completed") continue;
		const payload = nonNullRecord(row.payload);
		const candidate = structuredResultValue(
			payload?.resultProjection ?? payload?.data ?? payload?.result,
		);
		if (candidate === null || isToolErrorString(candidate)) continue;
		const toolInput = boundedDelegatedWidgetRecord(
			payload?.input ?? payload?.arguments,
		);
		// Provenance comes from the EVENT, not the result body.
		const toolName = typeof payload?.name === "string" ? payload.name : null;
		// Only app-qualified MCP names attest an app. Harness wrappers such as
		// tedix_mcp_call_tool can execute any authorized app through Code Mode.
		const producedByAppSlug = toolName?.includes("__")
			? toolName.split("__")[0] || undefined
			: undefined;
		visit(candidate, toolInput, producedByAppSlug);
		if (widgets.length >= MAX_DELEGATED_WIDGETS) break;
	}
	return widgets;
}
