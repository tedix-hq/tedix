import type { RestRoute } from "./cms-proxy-rest-types";

function bylineFieldBody(
	args: Record<string, unknown>,
): Record<string, unknown> {
	return {
		slug: args.slug,
		label: args.label,
		type: args.type,
		required: args.required,
		translatable: args.translatable,
		validation: args.validation,
		sortOrder: args.sortOrder,
	};
}

function bylineFieldUpdateBody(
	args: Record<string, unknown>,
): Record<string, unknown> {
	return {
		label: args.label,
		required: args.required,
		translatable: args.translatable,
		validation: args.validation,
		sortOrder: args.sortOrder,
	};
}

export const BYLINE_REST_ROUTES: Record<string, RestRoute> = {
	// Bylines and byline custom-field schema
	byline_list: {
		method: "GET",
		path: () => "/admin/bylines",
		query: (a) => {
			const q: Record<string, string> = {};
			if (a.search) q.search = String(a.search);
			if (a.isGuest !== undefined) q.isGuest = String(a.isGuest);
			if (a.userId) q.userId = String(a.userId);
			if (a.locale) q.locale = String(a.locale);
			if (a.cursor) q.cursor = String(a.cursor);
			if (a.limit) q.limit = String(a.limit);
			return q;
		},
	},
	byline_get: {
		method: "GET",
		path: (a) => `/admin/bylines/${a.id}`,
	},
	byline_create: {
		method: "POST",
		path: () => "/admin/bylines",
		body: (a) => ({
			slug: a.slug,
			displayName: a.displayName,
			bio: a.bio,
			avatarMediaId: a.avatarMediaId,
			websiteUrl: a.websiteUrl,
			userId: a.userId,
			isGuest: a.isGuest,
			locale: a.locale,
			translationOf: a.translationOf,
			customFields: a.customFields,
		}),
	},
	byline_update: {
		method: "PUT",
		path: (a) => `/admin/bylines/${a.id}`,
		body: (a) => ({
			slug: a.slug,
			displayName: a.displayName,
			bio: a.bio,
			avatarMediaId: a.avatarMediaId,
			websiteUrl: a.websiteUrl,
			userId: a.userId,
			isGuest: a.isGuest,
			customFields: a.customFields,
		}),
	},
	byline_delete: {
		method: "DELETE",
		path: (a) => `/admin/bylines/${encodeURIComponent(String(a.id))}`,
	},
	byline_translations: {
		method: "GET",
		path: (a) => `/admin/bylines/${a.id}/translations`,
	},
	byline_create_translation: {
		method: "POST",
		path: (a) => `/admin/bylines/${a.id}/translations`,
		body: (a) => ({
			locale: a.locale,
			slug: a.slug,
			displayName: a.displayName,
			bio: a.bio,
			avatarMediaId: a.avatarMediaId,
			websiteUrl: a.websiteUrl,
		}),
	},
	// Native Emdash 0.17 byline custom-field schema (7)
	list_byline_fields: {
		method: "GET",
		path: () => "/admin/byline-fields",
	},
	get_byline_field: {
		method: "GET",
		path: (a) => `/admin/byline-fields/${encodeURIComponent(String(a.slug))}`,
	},
	create_byline_field: {
		method: "POST",
		path: () => "/admin/byline-fields",
		body: bylineFieldBody,
	},
	update_byline_field: {
		method: "PATCH",
		path: (a) => `/admin/byline-fields/${encodeURIComponent(String(a.slug))}`,
		body: bylineFieldUpdateBody,
	},
	delete_byline_field: {
		method: "DELETE",
		path: (a) => `/admin/byline-fields/${encodeURIComponent(String(a.slug))}`,
	},
	get_byline_field_usage: {
		method: "GET",
		path: (a) =>
			`/admin/byline-fields/${encodeURIComponent(String(a.slug))}/usage`,
	},
	reorder_byline_fields: {
		method: "POST",
		path: () => "/admin/byline-fields/reorder",
		body: (a) => ({ slugs: a.slugs }),
	},
};
