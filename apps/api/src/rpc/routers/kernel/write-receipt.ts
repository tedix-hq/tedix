import { canonicalPlatformCallable } from "@tedix/api-contract/utils/platform-namespaces";
import {
	renderActionReceipt,
	type ActionReceipt,
} from "@tedix/api-contract/utils/action-receipt";
import {
	OsOutputSchema,
	OsOutputRevisionSchema,
} from "@tedix/api-contract/schemas/os-output-content";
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
export function plainReceiptTitle(title: string): string {
	return title
		.replace(/[[\]()<>`*_~#|\\!]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 80);
}

export function renderKernelWriteReceipt(input: {
	toolName: string;
	appSlug: string;
	data: unknown;
}): string {
	const actionReceipt = nonNullRecord(nonNullRecord(input.data)?.actionReceipt);
	if (actionReceipt && typeof actionReceipt.verified === "boolean")
		return renderActionReceipt(actionReceipt as unknown as ActionReceipt);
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
				? data.summary
				: "Catalog installation completed.";
		const results = Array.isArray(data?.results) ? data.results : [];
		const details = results.slice(0, 10).flatMap((value) => {
			const result = nonNullRecord(value);
			if (!result) return [];
			const name =
				typeof result.catalogAppName === "string"
					? result.catalogAppName
					: typeof result.query === "string"
						? result.query
						: "Catalog app";
			const status =
				typeof result.status === "string" ? result.status : "unknown";
			const reason =
				typeof result.reason === "string" ? ` — ${result.reason}` : "";
			return [`- ${name}: ${status}${reason}`];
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
			return `${verb} ${name ? `“${name}”` : `your ${kind}`}. [Open ${kind}](/outputs/${id}).`;
		}
	}
	const preview = boundedArgsJson({ result: input.data }, 300);
	return `Executed ${input.toolName} on ${input.appSlug}: ${preview}`;
}

/**
 * Bounded structured evidence for approved Home writes. Persist a size-capped
 * projection on the run metadata (alongside `kernelRoute`) so the Tedix OS transcript /
 * right rail can render it as a table/widget instead of only the text receipt —
 * without bloating D1. Arrays cap at 10 items, long strings truncate, and an
 * 8KB ceiling backstops any shape.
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
	hops?: unknown;
	layoutSpec?: unknown;
} | null {
	if (!evidence) return null;
	const cap = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.slice(0, 10).map(cap);
		if (value && typeof value === "object") {
			const out: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
				out[k] = cap(v);
			}
			return out;
		}
		if (typeof value === "string" && value.length > 500) {
			return `${value.slice(0, 500)}…`;
		}
		return value;
	};
	let data = cap(evidence.data);
	const json = JSON.stringify(data ?? null);
	if (json.length > 8000) {
		data = { truncated: true, preview: `${json.slice(0, 8000)}…` };
	}
	// Generative-rendering installment 1: the DETERMINISTIC json-render
	// layoutSpec the kernel projected from `data`. Already bounded by the mapper
	// (≤10 rows, ≤6 cols, ≤80-char cells), but cap defensively + drop it if it
	// somehow blows the size ceiling — evidence without a spec just text-renders.
	let layoutSpec: unknown;
	if (evidence.layoutSpec) {
		const capped = cap(evidence.layoutSpec);
		const specJson = JSON.stringify(capped ?? null);
		layoutSpec = specJson.length <= 8000 ? capped : undefined;
	}
	return {
		appSlug: evidence.appSlug,
		toolName: evidence.toolName,
		...(evidence.args ? { args: cap(evidence.args) } : {}),
		// Chronological attempted-call timeline (successful + failed). This is
		// what Tedix OS uses for durable/live parity when retries or fallback reads
		// happen mid-turn.
		...(evidence.attempts?.length ? { attempts: cap(evidence.attempts) } : {}),
		// Multi-hop reads: the earlier discovery calls (bounded; ≤2 entries by
		// construction).
		...(evidence.hops?.length ? { hops: cap(evidence.hops) } : {}),
		...(layoutSpec ? { layoutSpec } : {}),
		data,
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
