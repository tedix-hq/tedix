/**
 * Views the workspace agent shows in its chat answer. A view is the same
 * MCP Apps result Code Mode returns: data plus a json-render layout or
 * sandboxed HTML/CSS, addressed by a generated `ui://widgets/mcp-app/…`
 * resource. The chat renders it in the sandboxed widget frame tedi chat
 * already uses; nothing here runs code or writes workspace data.
 */

import { autoFixSpec, validateSpec, type Spec } from "@json-render/core";
import { LAYOUT_CATALOG_COMPONENTS } from "@tedix/api-contract/generated/layout-catalog-prompt";
import { isRecord } from "@tedix/api-contract/utils/is-record";

export const MAX_VIEWS_PER_TURN = 3;
export const MAX_VIEW_BYTES = 64 * 1024;

export interface ShownView {
	viewId: string;
	appSlug: string;
	resourceUri: string;
	title: string;
	/** Structured content handed to the frame. */
	toolResult: Record<string, unknown>;
}

type Scalar = string | number | boolean | null;

function isScalar(value: unknown): value is Scalar {
	return (
		value === null ||
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean"
	);
}

function label(key: string): string {
	return key
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.split(/[-_\s]+/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
}

function slug(text: string): string {
	return (
		text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 48) || "view"
	);
}

function columnFormat(key: string, rows: Array<Record<string, unknown>>) {
	const lower = key.toLowerCase();
	if (/(status|state|stage|priority|severity|disposition)/.test(lower))
		return "badge";
	if (key.endsWith("At") || lower.endsWith("_at")) return "date";
	if (rows.some((row) => typeof row[key] === "number")) return "number";
	const words = key
		.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.split(/[-_\s]+/);
	if (
		words.some((word) =>
			/^(date|time|created|updated|timestamp)$/.test(word),
		) &&
		rows.some((row) => typeof row[key] === "string")
	)
		return "date";
	return "text";
}

function firstRecordArray(
	data: Record<string, unknown>,
): { key: string; rows: Array<Record<string, unknown>> } | null {
	for (const [key, value] of Object.entries(data)) {
		// These keys are reserved for metadata in the tool result.
		if (key === "title" || key === "summary" || key === "layoutSpec") continue;
		if (Array.isArray(value) && value.length > 0 && value.every(isRecord))
			return { key, rows: value };
	}
	return null;
}

function textElement(text: string, variant: "body" | "muted") {
	return { type: "Text", props: { text, variant }, children: [] };
}

/** A table for the first list of records, otherwise a panel of facts. */
export function defaultLayoutSpec(
	title: string,
	summary: string | undefined,
	data: Record<string, unknown>,
): Record<string, unknown> {
	const head = {
		title: textElement(title, "body"),
		...(summary ? { summary: textElement(summary, "muted") } : {}),
	};
	const headIds = Object.keys(head);
	const table = firstRecordArray(data);
	if (table) {
		const keys = [
			...new Set(
				table.rows.flatMap((row) =>
					Object.keys(row).filter((key) => isScalar(row[key])),
				),
			),
		].slice(0, 6);
		return {
			root: "shell",
			elements: {
				shell: {
					type: "Stack",
					props: { direction: "vertical", gap: "sm" },
					children: [...headIds, "table"],
				},
				...head,
				table: {
					type: "DataTable",
					props: {
						columns: keys.map((key) => ({
							field: key,
							header: label(key),
							format: columnFormat(key, table.rows),
							sortable: true,
						})),
						data: {
							$state: `/${table.key.replaceAll("~", "~0").replaceAll("/", "~1")}`,
						},
						pageSize: 10,
						striped: true,
						compact: true,
					},
					children: [],
				},
			},
		};
	}
	const items = Object.entries(data)
		.filter((entry): entry is [string, Scalar] => isScalar(entry[1]))
		.slice(0, 12)
		.map(([key, value]) => ({
			label: label(key),
			value: value === null ? "—" : String(value),
		}));
	return {
		root: "shell",
		elements: {
			shell: {
				type: "Stack",
				props: { direction: "vertical", gap: "sm" },
				children: items.length ? [...headIds, "facts"] : headIds,
			},
			...head,
			...(items.length
				? {
						facts: {
							type: "KeyValuePanel",
							props: {
								items,
								columns: 2,
								density: "compact",
								variant: "plain",
							},
							children: [],
						},
					}
				: {}),
		},
	};
}

const layoutComponents = new Set<string>(LAYOUT_CATALOG_COMPONENTS);

function isElementKeys(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((key) => typeof key === "string");
}

function checkLayoutCycles(layout: Spec): void {
	const visiting = new Set<string>();
	const visited = new Set<string>();
	function visit(key: string) {
		const element = layout.elements[key];
		if (!element || visited.has(key)) return;
		if (visiting.has(key))
			throw new Error(
				`Invalid layoutSpec: element "${key}" has a circular reference`,
			);

		visiting.add(key);
		element.children?.forEach(visit);
		for (const children of Object.values(element.slots ?? {}))
			children.forEach(visit);
		visiting.delete(key);
		visited.add(key);
	}
	visit(layout.root);
}

function usableLayoutSpec(spec: unknown): Record<string, unknown> {
	if (
		!isRecord(spec) ||
		typeof spec.root !== "string" ||
		!isRecord(spec.elements)
	)
		throw new Error(
			"layoutSpec must be { root, elements }; omit it for a default table or facts view",
		);

	// The shared validator assumes typed elements. Check the input shape before
	// it walks references or moves misplaced element fields out of props.
	for (const [key, element] of Object.entries(spec.elements)) {
		if (!isRecord(element) || !isRecord(element.props))
			throw new Error(
				`Invalid layoutSpec: element "${key}" needs a props object`,
			);
		if (typeof element.type !== "string" || !layoutComponents.has(element.type))
			throw new Error(
				`Invalid layoutSpec: element "${key}" has an unknown component type; use a type from the json-render catalog`,
			);
		if (element.children !== undefined && !isElementKeys(element.children))
			throw new Error(
				`Invalid layoutSpec: children of "${key}" must be an array of element keys`,
			);
		if (
			element.slots !== undefined &&
			(!isRecord(element.slots) ||
				!Object.values(element.slots).every(isElementKeys))
		)
			throw new Error(
				`Invalid layoutSpec: slots of "${key}" must map to arrays of element keys`,
			);
		for (const repeat of [element.repeat, element.props.repeat]) {
			if (repeat === undefined) continue;
			if (
				!isRecord(repeat) ||
				(typeof repeat.statePath !== "string" &&
					(!isRecord(repeat.statePath) ||
						typeof repeat.statePath.$item !== "string"))
			)
				throw new Error(
					`Invalid layoutSpec: repeat on "${key}" needs a statePath`,
				);
		}
	}

	// Lookups in json-render should only see declared element keys.
	const layout = {
		...spec,
		elements: Object.assign(Object.create(null), spec.elements),
	} as Spec;
	checkLayoutCycles(layout);
	const initial = validateSpec(layout);
	if (initial.valid) return spec;

	const { spec: repaired } = autoFixSpec(layout);
	const fixed = {
		...spec,
		elements: { ...layout.elements, ...repaired.elements },
	};
	const recheck = validateSpec({
		...repaired,
		elements: Object.assign(Object.create(null), fixed.elements),
	});
	if (recheck.valid) return fixed;

	const issues = recheck.issues.slice(0, 8).map((issue) => issue.message);
	throw new Error(`Invalid layoutSpec: ${issues.join("; ")}`);
}

/**
 * Validate the model's input and shape the result the chat frame renders.
 * `appSlug` is the workspace organization's own gateway app: the MCP host
 * serves a person's session only for apps of the organization it was issued
 * for, so a view addressed to another organization's app cannot load.
 */
export function buildView(
	input: unknown,
	viewId: string,
	appSlug: string,
): ShownView {
	if (!isRecord(input)) throw new Error("views.show needs an input object");
	const title =
		typeof input.title === "string" && input.title.trim()
			? input.title.trim().slice(0, 120)
			: null;
	if (!title) throw new Error("views.show needs a title");
	const summary =
		typeof input.summary === "string" && input.summary.trim()
			? input.summary.trim().slice(0, 500)
			: undefined;
	const data = Array.isArray(input.data)
		? input.data.every(isRecord)
			? { rows: input.data }
			: null
		: isRecord(input.data)
			? input.data
			: input.html !== undefined && input.data === undefined
				? {}
				: null;
	if (!data)
		throw new Error(
			"views.show needs data as an object or an array of records",
		);
	const {
		generatedMcpApp: _generatedMcpApp,
		layoutSpec: _layoutSpec,
		...viewData
	} = data;
	const html = typeof input.html === "string" ? input.html.trim() : "";
	if (
		input.html !== undefined &&
		(!html || !summary || input.layoutSpec !== undefined)
	)
		throw new Error(
			"Custom views need non-empty html and a plain-text summary; omit layoutSpec",
		);
	const layoutId = slug(title);
	const route = html
		? "generated-app"
		: layoutId === "generated-app" || layoutId === "sidebar-app"
			? `view-${layoutId}`
			: layoutId;
	const toolResult = {
		...viewData,
		title,
		...(summary ? { summary } : {}),
		...(html
			? { generatedMcpApp: { html, renderMode: "sandboxed-html-css" } }
			: {
					layoutSpec:
						input.layoutSpec === undefined
							? defaultLayoutSpec(title, summary, viewData)
							: usableLayoutSpec(input.layoutSpec),
				}),
	};
	const bytes = new TextEncoder().encode(JSON.stringify(toolResult)).length;
	if (bytes > MAX_VIEW_BYTES)
		throw new Error(
			`View data is ${bytes} bytes; keep it under ${MAX_VIEW_BYTES} (show fewer rows or columns)`,
		);
	return {
		viewId,
		appSlug,
		resourceUri: `ui://widgets/mcp-app/${appSlug}/r/${route}.html`,
		title,
		toolResult,
	};
}
