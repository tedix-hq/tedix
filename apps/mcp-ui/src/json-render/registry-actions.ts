import { getByPath, setByPath } from "@json-render/core";
import type { Actions } from "@json-render/react";
import { openSafeExternalUrl } from "@tedix/widget-ui/safe-url";
import type { tedixCatalog } from "./catalog";

export const registryActions = {
	open_external: async (params) => {
		openSafeExternalUrl(params?.url);
	},
	// defineRegistry requires all catalog actions. Standalone previews have no
	// host for these; TedixRenderer supplies the real implementations.
	call_tool: async () => {},
	follow_up: async () => {},
	request_modal: async () => {},
	request_display_mode: async () => {},
	refine_search: async () => {},
	filter: async (params, setState, state) => {
		const targetPath =
			typeof params?.statePath === "string" ? params.statePath : "/items";
		const sourcePath =
			typeof params?.sourceStatePath === "string"
				? params.sourceStatePath
				: getByPath(state, "/allItems") !== undefined
					? "/allItems"
					: targetPath;
		const source = getByPath(state, sourcePath);
		if (!Array.isArray(source)) return;
		const rawValue =
			typeof params?.value === "string" ? params.value.trim() : "";
		const mode = params?.mode === "eq" ? "eq" : "includes";
		const nextRows =
			rawValue.length === 0
				? source
				: source.filter((row) => {
						if (!row || typeof row !== "object") return false;
						const fieldValue =
							typeof params?.field === "string" && params.field.length > 0
								? getByPath(
										row,
										`/${params.field.replace(/^\/+/, "").replace(/\./g, "/")}`,
									)
								: row;
						const haystack = String(fieldValue ?? "").toLowerCase();
						const needle = rawValue.toLowerCase();
						return mode === "eq"
							? haystack === needle
							: haystack.includes(needle);
					});
		setState((prev) => {
			const next = structuredClone((prev ?? {}) as Record<string, unknown>);
			setByPath(next, targetPath, nextRows);
			if (typeof params?.queryStatePath === "string") {
				setByPath(next, params.queryStatePath, rawValue);
			}
			return next;
		});
	},
	selectItem: async (params, setState, state) => {
		const index = typeof params?.index === "number" ? params.index : -1;
		if (index < 0) return;
		const sourcePath =
			typeof params?.sourcePath === "string" ? params.sourcePath : "/items";
		const targetPath =
			typeof params?.targetPath === "string"
				? params.targetPath
				: "/selectedItem";
		const source = getByPath(state, sourcePath);
		if (!Array.isArray(source) || index >= source.length) return;
		const item = source[index];
		setState((prev) => {
			const next = structuredClone((prev ?? {}) as Record<string, unknown>);
			setByPath(next, targetPath, item);
			return next;
		});
	},
	sort: async (params, setState, state) => {
		const targetPath =
			typeof params?.statePath === "string" ? params.statePath : "/items";
		const sourcePath =
			typeof params?.sourceStatePath === "string"
				? params.sourceStatePath
				: targetPath;
		const source = getByPath(state, sourcePath);
		if (!Array.isArray(source) || typeof params?.field !== "string") return;
		const direction = params?.direction === "desc" ? "desc" : "asc";
		const fieldPath = `/${params.field.replace(/^\/+/, "").replace(/\./g, "/")}`;
		const nextRows = [...source].sort((left, right) => {
			const leftValue = getByPath(left, fieldPath);
			const rightValue = getByPath(right, fieldPath);
			const comparison = String(leftValue ?? "").localeCompare(
				String(rightValue ?? ""),
				undefined,
				{ numeric: true, sensitivity: "base" },
			);
			return direction === "asc" ? comparison : -comparison;
		});
		setState((prev) => {
			const next = structuredClone((prev ?? {}) as Record<string, unknown>);
			setByPath(next, targetPath, nextRows);
			return next;
		});
	},
} satisfies Actions<typeof tedixCatalog>;
