import type { RestRoute } from "./cms-proxy-rest-types";
import { localeQuery } from "./cms-proxy-rest-query";

export const SITE_REST_ROUTES: Record<string, RestRoute> = {
	search: {
		method: "GET",
		path: () => "/search",
		query: (a) => {
			const q: Record<string, string> = { q: String(a.query) };
			if (a.collections) q.collections = (a.collections as string[]).join(",");
			if (a.locale) q.locale = String(a.locale);
			if (a.limit) q.limit = String(a.limit);
			return q;
		},
	},
	configure_search: {
		method: "POST",
		path: () => "/search/enable",
		body: (a) => ({
			collection: a.collection,
			enabled: a.enabled,
			weights: a.weights,
			tokenize: a.tokenize,
		}),
	},

	// Taxonomy definitions and locale-aware terms
	taxonomy_list: {
		method: "GET",
		path: () => "/taxonomies",
		query: localeQuery,
	},
	taxonomy_get: {
		method: "GET",
		path: (a) => `/taxonomies/${encodeURIComponent(String(a.name))}`,
		query: localeQuery,
	},
	taxonomy_translations: {
		method: "GET",
		path: (a) =>
			`/taxonomies/${encodeURIComponent(String(a.name))}/translations`,
		query: localeQuery,
	},
	taxonomy_create: {
		method: "POST",
		path: () => "/taxonomies",
		body: (a) => ({
			name: a.name,
			label: a.label,
			labelSingular: a.labelSingular,
			hierarchical: a.hierarchical,
			collections: a.collections,
			locale: a.locale,
			translationOf: a.translationOf,
		}),
	},
	taxonomy_update: {
		method: "PUT",
		path: (a) => `/taxonomies/${encodeURIComponent(String(a.name))}`,
		query: localeQuery,
		body: (a) => ({
			label: a.label,
			labelSingular: a.labelSingular,
			hierarchical: a.hierarchical,
			collections: a.collections,
		}),
	},
	taxonomy_delete: {
		method: "DELETE",
		path: (a) => `/taxonomies/${encodeURIComponent(String(a.name))}`,
	},
	taxonomy_list_terms: {
		method: "GET",
		path: (a) => `/taxonomies/${encodeURIComponent(String(a.taxonomy))}/terms`,
		query: (a) => {
			const q = localeQuery(a);
			if (a.includeCounts !== undefined)
				q.includeCounts = String(a.includeCounts);
			if (a.resolveFallback !== undefined)
				q.resolveFallback = String(a.resolveFallback);
			return q;
		},
	},
	taxonomy_term_translations: {
		method: "GET",
		path: (a) =>
			`/taxonomies/${encodeURIComponent(String(a.taxonomy))}/terms/${encodeURIComponent(String(a.termSlug))}/translations`,
		query: localeQuery,
	},
	taxonomy_create_term: {
		method: "POST",
		path: (a) => `/taxonomies/${encodeURIComponent(String(a.taxonomy))}/terms`,
		body: (a) => ({
			slug: a.slug,
			label: a.label,
			parentId: a.parentId,
			description: a.description,
			locale: a.locale,
			translationOf: a.translationOf,
		}),
	},
	taxonomy_update_term: {
		method: "PUT",
		path: (a) =>
			`/taxonomies/${encodeURIComponent(String(a.taxonomy))}/terms/${encodeURIComponent(String(a.termSlug))}`,
		query: localeQuery,
		body: (a) => ({
			slug: a.slug,
			label: a.label,
			parentId: a.parentId,
			description: a.description,
		}),
	},
	taxonomy_delete_term: {
		method: "DELETE",
		path: (a) =>
			`/taxonomies/${encodeURIComponent(String(a.taxonomy))}/terms/${encodeURIComponent(String(a.termSlug))}`,
		query: localeQuery,
	},
};

export const MENU_REST_ROUTES: Record<string, RestRoute> = {
	menu_list: { method: "GET", path: () => "/menus", query: localeQuery },
	menu_get: {
		method: "GET",
		path: (a) => `/menus/${a.name}`,
		query: localeQuery,
	},
	menu_translations: {
		method: "GET",
		path: (a) => `/menus/${encodeURIComponent(String(a.name))}/translations`,
		query: localeQuery,
	},
	menu_create: {
		method: "POST",
		path: () => "/menus",
		body: (a) => ({
			name: a.name,
			label: a.label,
			locale: a.locale,
			translationOf: a.translationOf,
		}),
	},
	menu_update: {
		method: "PUT",
		path: (a) => `/menus/${a.name}`,
		query: localeQuery,
		body: (a) => ({ label: a.label }),
	},
	menu_delete: {
		method: "DELETE",
		path: (a) => `/menus/${a.name}`,
		query: localeQuery,
	},
};
