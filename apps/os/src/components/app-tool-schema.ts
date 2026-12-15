import { CAPABILITY_SCOPE_METADATA } from "@tedix/mcp-shared/auth/scopes";
import { relativeTime } from "@/lib/time";
import type { ReviewInputSchema } from "./app-tools-shared";

/**
 * Tooltip for a required scope, read from `CAPABILITY_SCOPE_METADATA` in
 * @tedix/mcp-shared — the catalog that sits beside the scopes the edge
 * enforces, so this page cannot describe a scope that does not exist.
 * An unknown string passes through undescribed rather than being hidden: the
 * resolver can legitimately return a per-app `toolScopes` override that is not
 * in the capability catalog, and hiding it would under-report the requirement.
 */
export function scopeHint(scope: string): string {
	const meta = (
		CAPABILITY_SCOPE_METADATA as Record<string, { description?: string }>
	)[scope];
	return meta?.description
		? `${scope} — ${meta.description}`
		: `${scope} — required to call this tool`;
}

/** One input field whose definition differs between the live and held tool. */
export interface InputFieldChange {
	name: string;
	/** Null when the field is new. */
	before: string | null;
	/** Null when the field is removed. */
	after: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

export function inputFields(schema: ReviewInputSchema) {
	const properties = asRecord(schema?.properties) ?? {};
	const required = new Set(
		Array.isArray(schema?.required)
			? schema.required.filter((name) => typeof name === "string")
			: [],
	);
	return new Map(
		Object.entries(properties).map(([name, field]) => [
			name,
			{ field: asRecord(field) ?? {}, required: required.has(name) },
		]),
	);
}

/** "string, required — Customer email", from one JSON Schema property. */
export function describeInputField(
	field: Record<string, unknown>,
	required: boolean,
): string {
	const type = Array.isArray(field.type)
		? field.type.join(" or ")
		: typeof field.type === "string"
			? field.type
			: "any type";
	const parts = [type, required ? "required" : "optional"];
	if (Array.isArray(field.enum)) {
		parts.push(`one of ${field.enum.map((value) => String(value)).join(", ")}`);
	}
	const summary = parts.join(", ");
	return typeof field.description === "string" && field.description
		? `${summary} — ${field.description}`
		: summary;
}

/**
 * The input fields an owner must look at: added, removed, or changed. A field
 * whose JSON differs in a way the summary does not show still appears, so a
 * nested change is never reported as no change.
 */
export function inputFieldChanges(
	before: ReviewInputSchema,
	after: ReviewInputSchema,
): InputFieldChange[] {
	const old = inputFields(before);
	const next = inputFields(after);
	const names = [...new Set([...old.keys(), ...next.keys()])].sort();
	return names.flatMap((name) => {
		const was = old.get(name);
		const now = next.get(name);
		if (
			was &&
			now &&
			was.required === now.required &&
			JSON.stringify(was.field) === JSON.stringify(now.field)
		) {
			return [];
		}
		const beforeText = was ? describeInputField(was.field, was.required) : null;
		let afterText = now ? describeInputField(now.field, now.required) : null;
		if (beforeText !== null && afterText === beforeText) {
			afterText = `${afterText} (other settings changed)`;
		}
		return [{ name, before: beforeText, after: afterText }];
	});
}

/** Work → Needs you → Approvals, focused on one approval card. */
export function toolReviewApprovalHref(approvalId: string): string {
	return `/work?tab=needs-you&type=approvals&approval=${encodeURIComponent(approvalId)}`;
}

/** Synced rows come back on the next sync, so only hand-made ones can go. */
export function isToolDeletable(tool: {
	schemaSource?: string | null;
}): boolean {
	return !tool.schemaSource || tool.schemaSource === "manual";
}

export const SYNCED_TOOL_DELETE_REASON =
	"This tool is synced from its source and would come back on the next sync. Turn it off instead.";

/** "Schema synced 3 hours ago" or "Never synced". */
export function schemaFreshness(syncedAt: string | null | undefined): string {
	if (!syncedAt) return "Never synced";
	const ago = relativeTime(syncedAt);
	return ago ? `Schema synced ${ago}` : "Never synced";
}
