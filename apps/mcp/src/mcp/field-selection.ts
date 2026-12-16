import {
	MAX_RESPONSE_FIELD_LENGTH,
	MAX_RESPONSE_FIELDS,
} from "@tedix/api-contract/utils/tool-field-selection-schema";

export class ResponseSelectionError extends Error {}

export function readResponseFields(
	input: Record<string, unknown>,
	allowArrayNotation = false,
): string[] | undefined {
	if (!Object.hasOwn(input, "_fields")) return undefined;
	let fields = input._fields;
	if (allowArrayNotation && Array.isArray(fields)) {
		// Dotted paths already traverse arrays, so events[].id means events.id.
		fields = fields.map((path: unknown) =>
			typeof path === "string" ? path.replace(/\[\](?=\.|$)/g, "") : path,
		);
	}
	if (Array.isArray(fields) && fields.length > MAX_RESPONSE_FIELDS) {
		throw new ResponseSelectionError(
			`_fields accepts at most ${MAX_RESPONSE_FIELDS} paths; received ${fields.length}`,
		);
	}
	if (
		Array.isArray(fields) &&
		fields.some(
			(path) =>
				typeof path === "string" && path.length > MAX_RESPONSE_FIELD_LENGTH,
		)
	) {
		throw new ResponseSelectionError(
			`_fields paths must be at most ${MAX_RESPONSE_FIELD_LENGTH} characters long`,
		);
	}
	if (
		!Array.isArray(fields) ||
		fields.some(
			(path) =>
				typeof path !== "string" ||
				path
					.split(".")
					.some(
						(part) =>
							!part || ["__proto__", "constructor", "prototype"].includes(part),
					),
		)
	) {
		throw new ResponseSelectionError(
			"_fields must be an array of non-empty dotted response paths without prototype keys",
		);
	}
	return fields;
}

interface Selection {
	whole: boolean;
	children: Map<string, Selection>;
}

export function selectResponseFields(value: unknown, paths: string[]): unknown {
	const root: Selection = { whole: false, children: new Map() };
	for (const path of paths) {
		let node = root;
		for (const key of path.split(".")) {
			if (!node.children.has(key))
				node.children.set(key, { whole: false, children: new Map() });
			node = node.children.get(key)!;
		}
		node.whole = true;
	}
	const project = (input: unknown, node: Selection): unknown => {
		if (node.whole) return input;
		if (Array.isArray(input))
			return input.map((item) => project(item, node) ?? {});
		const output: Record<string, unknown> = {};
		if (input !== null && typeof input === "object") {
			for (const [key, child] of node.children) {
				if (!Object.hasOwn(input, key)) continue;
				const selected = project(
					(input as Record<string, unknown>)[key],
					child,
				);
				if (selected !== undefined)
					Object.defineProperty(output, key, {
						value: selected,
						enumerable: true,
						configurable: true,
						writable: true,
					});
			}
		}
		return Object.keys(output).length ? output : undefined;
	};
	return project(value, root) ?? {};
}

export function readFieldSelectionMetrics(result: unknown): {
	responseBytesBefore?: number;
	responseBytesAfter?: number;
} {
	const metrics = (result as { _meta?: Record<string, unknown> } | null)
		?._meta?.["tedix/fieldSelection"] as Record<string, unknown> | undefined;
	return metrics &&
		typeof metrics.responseBytesBefore === "number" &&
		typeof metrics.responseBytesAfter === "number"
		? {
				responseBytesBefore: metrics.responseBytesBefore,
				responseBytesAfter: metrics.responseBytesAfter,
			}
		: {};
}
