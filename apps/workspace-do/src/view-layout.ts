import { isRecord } from "@tedix/api-contract/utils/is-record";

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
