import type { JsonValue } from "../schemas/common";
import {
	CatalogSurfaceConfigSchema,
	type CatalogDynamicValue,
	type CatalogElement,
	type CatalogSurfaceConfig,
} from "../schemas/os-catalog-surface";
import { isRecord } from "./is-record";

/** Read a slash-delimited state path (`/filters/period` or `filters.period`). */
export function readStatePath(
	state: Record<string, unknown>,
	rawPath: string,
): unknown {
	const parts = rawPath.replace(/^\/+/, "").split(/[/.]/).filter(Boolean);
	let cursor: unknown = state;
	for (const part of parts) {
		if (!isRecord(cursor) || !Object.hasOwn(cursor, part)) return undefined;
		cursor = cursor[part];
	}
	return cursor;
}

/** Immutably set a slash-delimited state path, returning the updated state object. */
export function writeStatePath(
	state: Record<string, JsonValue>,
	rawPath: string,
	value: JsonValue,
): Record<string, JsonValue> {
	const parts = rawPath.replace(/^\/+/, "").split(/[/.]/).filter(Boolean);
	if (parts.length === 0) return state;
	const clone = structuredClone(state);
	let cursor: Record<string, JsonValue> = clone;
	for (let i = 0; i < parts.length - 1; i++) {
		const key = parts[i]!;
		const next = cursor[key];
		if (!isRecord(next)) {
			cursor[key] = {};
		}
		cursor = cursor[key] as Record<string, JsonValue>;
	}
	cursor[parts[parts.length - 1]!] = value;
	return clone;
}

/**
 * Normalize a Google A2UI (`v0.9` / `1.0`) adjacency-list payload
 * (`surfaceUpdate` / `updateComponents` + `dataModelUpdate`) into a validated
 * `CatalogSurfaceConfig`.
 */
export function normalizeA2uiToCatalogSurface(
	payload: unknown,
): CatalogSurfaceConfig {
	if (!isRecord(payload)) {
		throw new Error("A2UI payload must be an object");
	}
	const update = isRecord(payload.surfaceUpdate)
		? payload.surfaceUpdate
		: isRecord(payload.updateComponents)
			? payload.updateComponents
			: null;
	if (!update || !Array.isArray(update.components)) {
		return CatalogSurfaceConfigSchema.parse(payload);
	}

	const state: Record<string, JsonValue> = isRecord(payload.state)
		? { ...(payload.state as Record<string, JsonValue>) }
		: {};
	if (
		isRecord(payload.dataModelUpdate) &&
		Array.isArray(payload.dataModelUpdate.contents)
	) {
		for (const entry of payload.dataModelUpdate.contents) {
			if (!isRecord(entry) || typeof entry.key !== "string") continue;
			const val =
				entry.valueString ?? entry.valueNumber ?? entry.valueBoolean ?? null;
			state[entry.key] = val as JsonValue;
		}
	}

	const rawById = new Map<string, Record<string, unknown>>();
	for (const item of update.components) {
		if (isRecord(item) && typeof item.id === "string") {
			rawById.set(item.id, item);
		}
	}

	const textOf = (raw: unknown): string => {
		if (typeof raw === "string") {
			const target = rawById.get(raw);
			if (target) {
				if (typeof target.text === "string") return target.text;
				if (isRecord(target.component) && isRecord(target.component.Text)) {
					const inner = target.component.Text.text;
					if (isRecord(inner) && typeof inner.literalString === "string")
						return inner.literalString;
				}
			}
			return raw;
		}
		if (isRecord(raw) && typeof raw.literalString === "string")
			return raw.literalString;
		return "";
	};

	const childrenOf = (raw: unknown): string[] => {
		if (Array.isArray(raw))
			return raw.filter((id): id is string => typeof id === "string");
		if (isRecord(raw) && Array.isArray(raw.explicitList)) {
			return raw.explicitList.filter(
				(id): id is string => typeof id === "string",
			);
		}
		return [];
	};

	const elements: Record<string, CatalogElement> = {};
	for (const [id, comp] of rawById.entries()) {
		let kind = typeof comp.component === "string" ? comp.component : "";
		let props: Record<string, unknown> = comp;
		if (isRecord(comp.component)) {
			const [firstKey, firstProps] = Object.entries(comp.component)[0] ?? [];
			if (firstKey && isRecord(firstProps)) {
				kind = firstKey;
				props = firstProps;
			}
		}

		if (kind === "Card") {
			elements[id] = {
				type: "Card",
				...(typeof props.title === "string" ? { title: props.title } : {}),
				children:
					typeof props.child === "string"
						? [props.child]
						: childrenOf(props.children),
			};
		} else if (kind === "Column" || kind === "Row") {
			elements[id] = {
				type: "Stack",
				direction: kind === "Row" ? "horizontal" : "vertical",
				children: childrenOf(props.children),
			};
		} else if (kind === "Text") {
			const hint = props.usageHint;
			elements[id] = {
				type: "Text",
				text: (props.text ?? "") as CatalogDynamicValue,
				variant:
					hint === "h1"
						? "title"
						: hint === "h2" || hint === "h3"
							? "section"
							: hint === "caption"
								? "caption"
								: "body",
			};
		} else if (kind === "Button") {
			const label = textOf(props.label ?? props.child) || "Action";
			elements[id] = {
				type: "Button",
				label,
				variant: props.variant === "primary" ? "primary" : "secondary",
				action: { kind: "refresh" },
			};
		} else {
			elements[id] = {
				type: "Text",
				text: textOf(props.text) || kind,
			};
		}
	}

	const rootId =
		(isRecord(payload.beginRendering) &&
		typeof payload.beginRendering.root === "string"
			? payload.beginRendering.root
			: null) ??
		(Object.hasOwn(elements, "root")
			? "root"
			: (Object.keys(elements)[0] ?? "root"));

	return CatalogSurfaceConfigSchema.parse({
		version: 1,
		state,
		root: rootId,
		elements,
	});
}
