import { canonicalPlatformCallable } from "@tedix/api-contract/utils/platform-namespaces";
import { renderActionReceipt } from "@tedix/api-contract/utils/action-receipt";
import {
	OsOutputSchema,
	OsOutputRevisionSchema,
} from "@tedix/api-contract/schemas/os-output-content";
import { OsPresentationLayoutWarningSchema } from "@tedix/api-contract/schemas/os-output-presentation";
import { boundedArgsJson, nonNullRecord } from "./runtime-shared";

const savedOutputReceiptSchema = OsOutputSchema.pick({ id: true, kind: true });

const savedRevisionReceiptSchema = OsOutputRevisionSchema.pick({
	id: true,
	outputId: true,
});

/** Keep exact authoring identity outside the size-bounded result preview. */
export function kernelOutputReceipt(input: {
	toolName: string;
	data: unknown;
}): {
	outputId: string;
	revisionId: string;
} | null {
	if (
		input.toolName !== "os.create_os_output" &&
		input.toolName !== "os__create_os_output"
	)
		return null;
	const data = nonNullRecord(input.data);
	const output = savedOutputReceiptSchema.safeParse(data?.output);
	const revision = savedRevisionReceiptSchema.safeParse(data?.revision);
	if (
		!output.success ||
		!revision.success ||
		revision.data.outputId !== output.data.id
	)
		return null;
	return { outputId: output.data.id, revisionId: revision.data.id };
}

const editedOutputReceiptSchema = OsOutputSchema.pick({
	id: true,
	kind: true,
	title: true,
});

/** OS output edits whose result is `{ output, revision }`, by bare tool name. */
export const OUTPUT_EDIT_RECEIPT_VERBS: ReadonlyMap<string, string> = new Map([
	["patch_os_document", "Updated"],
	["patch_os_slides", "Updated"],
	["set_os_sheet_range", "Updated"],
	["revise_os_output", "Updated"],
	["rename_os_output", "Renamed to"],
]);

/** The title is tool-authored text: keep it plain so it cannot become markup. */
export function plainReceiptTitle(title: string, limit = 80): string {
	return title
		.replace(/[[\]()<>`*_~#|\\!]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, limit);
}

function plainCatalogReceiptText(text: string, limit?: number): string {
	return plainReceiptTitle(
		text.replace(/\[([^[\]]*)\]\([^)]*\)/g, "$1"),
		limit,
	);
}

/** The receipt a tool returned, or null when a part the sentence needs is missing. */
function readActionReceipt(
	value: unknown,
): Parameters<typeof renderActionReceipt>[0] | null {
	const receipt = nonNullRecord(value);
	if (
		typeof receipt?.operation !== "string" ||
		typeof receipt.actor !== "string" ||
		typeof receipt.verified !== "boolean" ||
		typeof receipt.state !== "string"
	)
		return null;
	return {
		operation: receipt.operation,
		actor: receipt.actor,
		verified: receipt.verified,
		state: receipt.state,
		url: typeof receipt.url === "string" ? receipt.url : null,
	};
}

export function renderKernelWriteReceipt(input: {
	toolName: string;
	appSlug: string;
	data: unknown;
	connected?: boolean;
}): string {
	const actionReceipt = readActionReceipt(
		nonNullRecord(input.data)?.actionReceipt,
	);
	if (input.connected && actionReceipt?.verified !== true)
		return `The app “${plainReceiptTitle(input.appSlug)}” reported that the approved change went through.`;
	if (actionReceipt) return renderActionReceipt(actionReceipt);
	if (/^kernel(?:\.|__)rename_conversation$/.test(input.toolName)) {
		const conversation = nonNullRecord(nonNullRecord(input.data)?.conversation);
		if (typeof conversation?.title === "string" && conversation.title.trim()) {
			return `Renamed this conversation to “${plainReceiptTitle(conversation.title)}”.`;
		}
	}
	if (
		canonicalPlatformCallable(input.toolName) ===
			"organizations.install_tenant_mcp_app" ||
		canonicalPlatformCallable(input.toolName) ===
			"organizations.install_tenant_mcp_apps"
	) {
		const data = nonNullRecord(input.data);
		const summary =
			typeof data?.summary === "string"
				? plainCatalogReceiptText(data.summary, 500)
				: "Catalog installation completed.";
		const results = Array.isArray(data?.results) ? data.results : [];
		const details = results.slice(0, 10).flatMap((value) => {
			const result = nonNullRecord(value);
			if (!result) return [];
			const name =
				typeof result.catalogAppName === "string"
					? plainCatalogReceiptText(result.catalogAppName)
					: typeof result.query === "string"
						? plainCatalogReceiptText(result.query)
						: "Catalog app";
			const status =
				typeof result.status === "string" ? result.status : "unknown";
			const reason =
				typeof result.reason === "string"
					? plainCatalogReceiptText(result.reason, 500)
					: "";
			return [`- ${name}: ${status}${reason ? ` — ${reason}` : ""}`];
		});
		return [summary, ...details].join("\n");
	}
	if (
		input.toolName === "os.create_os_output" ||
		input.toolName === "os__create_os_output"
	) {
		const parsed = savedOutputReceiptSchema.safeParse(
			nonNullRecord(input.data)?.output,
		);
		if (parsed.success) {
			const { id, kind } = parsed.data;
			return `Saved your ${kind}. [Open ${kind}](/outputs/${id}).`;
		}
	}
	const bareOsTool = /^os(?:\.|__)(.+)$/.exec(input.toolName)?.[1];
	const verb = bareOsTool ? OUTPUT_EDIT_RECEIPT_VERBS.get(bareOsTool) : null;
	if (verb) {
		const parsed = editedOutputReceiptSchema.safeParse(
			nonNullRecord(input.data)?.output,
		);
		if (parsed.success) {
			const { id, kind, title } = parsed.data;
			const name = plainReceiptTitle(title);
			const result = `${verb} ${name ? `“${name}”` : `your ${kind}`}. [Open ${kind}](/outputs/${id}).`;
			const warnings =
				bareOsTool === "patch_os_slides"
					? OsPresentationLayoutWarningSchema.array()
							.max(40)
							.safeParse(nonNullRecord(input.data)?.layoutWarnings)
					: undefined;
			if (!warnings?.success || !warnings.data.length) return result;
			const slides = [...new Set(warnings.data.map(({ slide }) => slide))];
			return `${result} Layout check flagged possible overflow or overlap on ${slides.length === 1 ? "slide" : "slides"} ${slides.join(", ")}.`;
		}
	}
	const preview = boundedArgsJson({ result: input.data }, 300);
	return `Executed ${input.toolName} on ${input.appSlug}: ${preview}`;
}

/**
 * Bounded structured evidence for approved Home writes. Persist a size-capped
 * projection on the run metadata (alongside `kernelRoute`) so the Tedix OS transcript /
 * right rail can render it as a table/widget instead of only the text receipt —
 * without bloating D1. Each structured field is capped at 8,000 serialized
 * UTF-8 bytes.
 */
export function boundKernelWriteEvidence(
	evidence:
		| {
				appSlug: string;
				toolName: string;
				args?: Record<string, unknown>;
				data: unknown;
				attempts?: Array<{
					toolName: string;
					args?: Record<string, unknown>;
					status: "completed" | "failed";
					data?: unknown;
					error?: string;
				}>;
				hops?: Array<{ toolName: string; args?: Record<string, unknown> }>;
				layoutSpec?: Record<string, unknown>;
		  }
		| null
		| undefined,
): {
	appSlug: string;
	toolName: string;
	args?: unknown;
	data: unknown;
	attempts?: unknown;
	hops?: unknown;
	layoutSpec?: unknown;
} | null {
	if (!evidence) return null;
	const maxFieldBytes = 8000;
	const encoder = new TextEncoder();
	const boundField = (value: unknown, allowPreview = true): unknown => {
		let remainingNodes = 512;
		let truncated = false;
		const cap = (value: unknown, depth: number): unknown => {
			if (depth > 12 || remainingNodes-- <= 0) {
				truncated = true;
				return null;
			}
			if (Array.isArray(value)) {
				return value.slice(0, 10).map((item) => cap(item, depth + 1));
			}
			if (value && typeof value === "object") {
				const record = value as Record<string, unknown>;
				const out: Record<string, unknown> = Object.create(null);
				let keys = 0;
				for (const key in record) {
					if (!Object.hasOwn(record, key)) continue;
					if (
						++keys > 100 ||
						key.length > maxFieldBytes ||
						remainingNodes <= 0
					) {
						truncated = true;
						break;
					}
					out[key] = cap(record[key], depth + 1);
				}
				return out;
			}
			if (typeof value === "string" && value.length > 500) {
				return `${value.slice(0, 500)}…`;
			}
			return value;
		};
		const capped = cap(value, 0);
		const json = JSON.stringify(capped) ?? "null";
		if (!truncated && encoder.encode(json).byteLength <= maxFieldBytes) {
			return capped;
		}
		if (!allowPreview) return undefined;
		// Each UTF-16 code unit can take up to six bytes after JSON escaping.
		return { truncated: true, preview: `${json.slice(0, 1200)}…` };
	};
	// The renderer needs a complete layout spec; let it fall back to text.
	const layoutSpec = boundField(evidence.layoutSpec, false);
	return {
		appSlug: evidence.appSlug,
		toolName: evidence.toolName,
		...(evidence.args ? { args: boundField(evidence.args) } : {}),
		// Chronological attempted-call timeline (successful + failed). This is
		// what Tedix OS uses for durable/live parity when retries or fallback reads
		// happen mid-turn.
		...(evidence.attempts?.length
			? { attempts: boundField(evidence.attempts) }
			: {}),
		// Multi-hop reads: the earlier discovery calls (bounded; ≤2 entries by
		// construction).
		...(evidence.hops?.length ? { hops: boundField(evidence.hops) } : {}),
		...(layoutSpec ? { layoutSpec } : {}),
		data: boundField(evidence.data),
	};
}

export function extractKernelWriteExecutionId(
	data: unknown,
): string | undefined {
	const keys = new Set([
		"id",
		"draftId",
		"messageId",
		"resourceId",
		"threadId",
	]);
	const seen = new Set<unknown>();
	const search = (value: unknown, depth: number): string | undefined => {
		if (depth > 4 || !value || typeof value !== "object") return undefined;
		if (seen.has(value)) return undefined;
		seen.add(value);
		if (Array.isArray(value)) {
			for (const item of value) {
				const found = search(item, depth + 1);
				if (found) return found;
			}
			return undefined;
		}
		for (const [key, child] of Object.entries(value)) {
			if (keys.has(key) && typeof child === "string" && child.length > 0) {
				return child;
			}
		}
		for (const child of Object.values(value)) {
			const found = search(child, depth + 1);
			if (found) return found;
		}
		return undefined;
	};
	return search(data, 0);
}
