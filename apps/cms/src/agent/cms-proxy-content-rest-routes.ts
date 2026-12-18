import { calendarQuery } from "emdash/api/schemas";
import type { RestRoute } from "./cms-proxy-rest-types";
import {
	contentListQueryParams,
	localeQuery,
	lockQuery,
} from "./cms-proxy-rest-query";

export const CONTENT_REST_ROUTES: Record<string, RestRoute> = {
	list_calendar_entries: {
		method: "GET",
		path: () => "/calendar",
		query: (a) => {
			const parsed = calendarQuery.parse(a);
			return {
				from: parsed.from,
				to: parsed.to,
				limit: String(parsed.limit),
				...(parsed.cursor ? { cursor: parsed.cursor } : {}),
			};
		},
	},
	content_list: {
		method: "GET",
		path: (a) => `/content/${a.collection}`,
		query: contentListQueryParams,
	},
	list_content_byline_entries: {
		method: "GET",
		path: (a) => `/content/${a.collection}`,
		query: contentListQueryParams,
	},
	list_content_authors: {
		method: "GET",
		path: (a) => `/content/${a.collection}/authors`,
	},
	content_get: {
		method: "GET",
		path: (a) => `/content/${a.collection}/${a.id}`,
		query: (a) => {
			const q: Record<string, string> = {};
			if (a.locale) q.locale = String(a.locale);
			return q;
		},
	},
	content_preview_url: {
		method: "POST",
		path: (a) => `/content/${a.collection}/${a.id}/preview-url`,
		body: (a) => ({
			expiresIn: a.expiresIn,
			pathPattern: a.pathPattern,
		}),
	},
	content_create: {
		method: "POST",
		path: (a) => `/content/${a.collection}`,
		body: (a) => ({
			data: a.data,
			slug: a.slug,
			status: a.status,
			locale: a.locale,
			translationOf: a.translationOf,
			references: a.references,
		}),
	},
	// content_update accepts seo / bylines / publishedAt directly — no SQL fallback needed.
	content_update: {
		method: "PUT",
		path: (a) => `/content/${a.collection}/${a.id}`,
		body: (a) => ({
			data: a.data,
			slug: a.slug,
			status: a.status,
			seo: a.seo,
			bylines: a.bylines,
			publishedAt: a.publishedAt,
			references: a.references,
			migrateBlocks: a.migrateBlocks,
			replaceBlocks: a.replaceBlocks,
			_rev: a._rev,
			overrideLock: a.overrideLock === true ? true : undefined,
		}),
	},
	content_delete: {
		method: "DELETE",
		path: (a) => `/content/${a.collection}/${a.id}`,
		query: lockQuery,
	},
	content_restore: {
		method: "POST",
		path: (a) => `/content/${a.collection}/${a.id}/restore`,
	},
	content_permanent_delete: {
		method: "DELETE",
		path: (a) => `/content/${a.collection}/${a.id}/permanent`,
		query: lockQuery,
	},
	// Optional publishedAt ISO timestamp override (gated by content:publish_any scope).
	content_publish: {
		method: "POST",
		path: (a) => `/content/${a.collection}/${a.id}/publish`,
		query: localeQuery,
		body: (a) =>
			a.publishedAt || a._rev !== undefined || a.overrideLock === true
				? {
						publishedAt: a.publishedAt,
						_rev: a._rev,
						overrideLock: a.overrideLock === true ? true : undefined,
					}
				: undefined,
	},
	content_unpublish: {
		method: "POST",
		path: (a) => `/content/${a.collection}/${a.id}/unpublish`,
		query: localeQuery,
		body: (a) => ({
			_rev: a._rev,
			overrideLock: a.overrideLock === true ? true : undefined,
		}),
	},
	content_schedule: {
		method: "POST",
		path: (a) => `/content/${a.collection}/${a.id}/schedule`,
		query: localeQuery,
		body: (a) => ({
			scheduledAt: a.scheduledAt,
			_rev: a._rev,
			overrideLock: a.overrideLock === true ? true : undefined,
		}),
	},
	content_unschedule: {
		method: "DELETE",
		path: (a) => `/content/${a.collection}/${a.id}/schedule`,
		query: localeQuery,
	},
	content_compare: {
		method: "GET",
		path: (a) => `/content/${a.collection}/${a.id}/compare`,
		query: localeQuery,
	},
	content_discard_draft: {
		method: "POST",
		path: (a) => `/content/${a.collection}/${a.id}/discard-draft`,
		query: localeQuery,
		body: (a) => ({
			_rev: a._rev,
			overrideLock: a.overrideLock === true ? true : undefined,
		}),
	},
	content_list_trashed: {
		method: "GET",
		path: (a) => `/content/${a.collection}/trash`,
		query: (a) => {
			const q: Record<string, string> = {};
			if (a.limit) q.limit = String(a.limit);
			if (a.cursor) q.cursor = String(a.cursor);
			return q;
		},
	},
	content_duplicate: {
		method: "POST",
		path: (a) => `/content/${a.collection}/${a.id}/duplicate`,
	},
	content_translations: {
		method: "GET",
		path: (a) => `/content/${a.collection}/${a.id}/translations`,
	},
	content_get_terms: {
		method: "GET",
		path: (a) =>
			`/content/${a.collection}/${a.id}/terms/${encodeURIComponent(String(a.taxonomy))}`,
	},
	content_set_terms: {
		method: "POST",
		path: (a) =>
			`/content/${a.collection}/${a.id}/terms/${encodeURIComponent(String(a.taxonomy))}`,
		body: (a) => ({ termIds: a.termIds }),
	},
};

export const REVISION_REST_ROUTES: Record<string, RestRoute> = {
	revision_list: {
		method: "GET",
		path: (a) => `/content/${a.collection}/${a.id}/revisions`,
		query: (a) => {
			const q: Record<string, string> = {};
			if (a.limit) q.limit = String(a.limit);
			return q;
		},
	},
	revision_restore: {
		method: "POST",
		path: (a) => `/revisions/${a.revisionId}/restore`,
		body: (a) => ({ overrideLock: a.overrideLock === true ? true : undefined }),
	},
};
