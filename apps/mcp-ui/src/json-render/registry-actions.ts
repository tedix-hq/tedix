import { getByPath, setByPath } from "@json-render/core";
import type { Actions } from "@json-render/react";
import { openSafeExternalUrl, safeLinkHref } from "@tedix/widget-ui/safe-url";
import { appendUtmParams, type UtmParams } from "../lib/utm";
import type { tedixCatalog } from "./catalog";

export const registryActions = {
	// URLs from layout specs must pass the scheme allowlist before opening.
	open_url: async (params, _setState, state) => {
		const href = safeLinkHref(params?.url);
		if (href === undefined) {
			openSafeExternalUrl(params?.url);
			return;
		}
		const utmParams = (state as Record<string, unknown>)?._utmParams as
			| UtmParams
			| undefined;
		openSafeExternalUrl(appendUtmParams(href, utmParams));
	},
	open_external: async (params, _setState, _state) => {
		// Placeholder — overridden at runtime by TedixRenderer with MCP Apps hook
		openSafeExternalUrl(params?.url);
	},
	call_tool: async (_params) => {
		// Placeholder — overridden at runtime by TedixRenderer, which routes
		// through the MCP Apps host bridge. The name and
		// arguments come from the layout spec, and the HOST decides whether
		// that tool exists and is permitted — this action grants nothing.
	},
	follow_up: async (_params, _ctx) => {
		// Runtime override required: TedixRenderer injects the real sendFollowUpMessage
		// handler before mount. This fallback is never reached in production.
	},
	request_modal: async (_params) => {
		// Placeholder — overridden at runtime by TedixRenderer with MCP Apps hook
	},
	request_display_mode: async (_params) => {
		// Placeholder — overridden at runtime by TedixRenderer with MCP Apps hook
	},
	refine_search: async (_params) => {
		// Placeholder — overridden at runtime by TedixRenderer with MCP Apps hook
	},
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
