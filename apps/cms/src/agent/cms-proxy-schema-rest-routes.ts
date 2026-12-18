import {
	createCollectionBody,
	updateCollectionBody,
	createSectionBody,
	updateSectionBody,
	sectionsListQuery,
} from "emdash/api/schemas";
import type { RestRoute } from "./cms-proxy-rest-types";

function inferAllowedMimeTypes(
	args: Record<string, unknown>,
): string[] | undefined {
	const type = typeof args.type === "string" ? args.type : "";
	const slug = typeof args.slug === "string" ? args.slug.toLowerCase() : "";
	const label = typeof args.label === "string" ? args.label.toLowerCase() : "";
	const name = `${slug} ${label}`;

	if (Array.isArray(args.allowedTypes)) {
		const values = args.allowedTypes.filter(
			(value): value is string => typeof value === "string" && value.length > 0,
		);
		return values.length > 0 ? values : undefined;
	}

	if (type === "image") return ["image/"];
	if (type !== "file") return undefined;
	if (/\b(pdf|document|whitepaper|brochure|guide)\b/.test(name))
		return ["application/pdf"];
	if (/\b(logo|avatar|image|photo|og|favicon)\b/.test(name)) return ["image/"];
	return undefined;
}

function schemaFieldBody(
	args: Record<string, unknown>,
): Record<string, unknown> {
	const validation =
		args.validation &&
		typeof args.validation === "object" &&
		!Array.isArray(args.validation)
			? { ...(args.validation as Record<string, unknown>) }
			: {};
	const allowedMimeTypes = inferAllowedMimeTypes(args);
	if (allowedMimeTypes && !validation.allowedMimeTypes) {
		validation.allowedMimeTypes = allowedMimeTypes;
	}

	return {
		slug: args.slug,
		label: args.label,
		type: args.type,
		required: args.required,
		unique: args.unique,
		defaultValue: args.defaultValue,
		validation:
			Object.keys(validation).length > 0 ? validation : args.validation,
		widget: args.widget,
		options: args.options,
		sortOrder: args.sortOrder,
		searchable: args.searchable,
		indexed: args.indexed,
		translatable: args.translatable,
	};
}

export const SECTION_REST_ROUTES: Record<string, RestRoute> = {
	list_sections: {
		method: "GET",
		path: () => "/sections",
		query: (args) => {
			const parsed = sectionsListQuery.parse(args);
			return Object.fromEntries(
				Object.entries(parsed)
					.filter(([, value]) => value !== undefined)
					.map(([key, value]) => [key, String(value)]),
			);
		},
	},
	get_section: {
		method: "GET",
		path: (a) => `/sections/${encodeURIComponent(String(a.slug))}`,
	},
	create_section: {
		method: "POST",
		path: () => "/sections",
		body: (a) => createSectionBody.parse(a),
	},
	update_section: {
		method: "PUT",
		path: (a) => `/sections/${encodeURIComponent(String(a.slug))}`,
		body: (a) => updateSectionBody.parse(a.changes),
	},
	delete_section: {
		method: "DELETE",
		path: (a) => `/sections/${encodeURIComponent(String(a.slug))}`,
	},
};

export const SCHEMA_REST_ROUTES: Record<string, RestRoute> = {
	schema_list_collections: { method: "GET", path: () => "/schema/collections" },
	schema_get_collection: {
		method: "GET",
		path: (a) => `/schema/collections/${a.slug}`,
		query: () => ({ includeFields: "true" }),
	},
	schema_list_block_types: { method: "GET", path: () => "/schema/block-types" },
	schema_get_block_type: {
		method: "GET",
		path: (a) => `/schema/block-types/${encodeURIComponent(String(a.slug))}`,
	},
	schema_create_block_type: {
		method: "POST",
		path: () => "/schema/block-types",
		body: (a) => ({
			slug: a.slug,
			label: a.label,
			description: a.description,
			icon: a.icon,
			category: a.category,
			fields: a.fields,
		}),
	},
	schema_update_block_type: {
		method: "PUT",
		path: (a) => `/schema/block-types/${encodeURIComponent(String(a.slug))}`,
		body: (a) => ({
			expectedFingerprint: a.expectedFingerprint,
			label: a.label,
			description: a.description,
			icon: a.icon,
			category: a.category,
			fields: a.fields,
			breaking: a.breaking,
		}),
	},
	schema_activate_block_type_version: {
		method: "POST",
		path: (a) =>
			`/schema/block-types/${encodeURIComponent(String(a.slug))}/versions/${a.version}/activate`,
		body: (a) => ({ expectedFingerprint: a.expectedFingerprint }),
	},
	schema_create_collection: {
		method: "POST",
		path: () => "/schema/collections",
		body: (a) => createCollectionBody.omit({ source: true }).parse(a),
	},
	schema_update_collection: {
		method: "PUT",
		path: (a) => `/schema/collections/${a.slug}`,
		body: (a) => updateCollectionBody.parse(a),
	},
	schema_delete_collection: {
		method: "DELETE",
		path: (a) => `/schema/collections/${a.slug}`,
		query: (a) => {
			const q: Record<string, string> = {};
			if (a.force) q.force = "true";
			return q;
		},
	},
	schema_create_field: {
		method: "POST",
		path: (a) => `/schema/collections/${a.collection}/fields`,
		body: schemaFieldBody,
	},
	schema_update_field: {
		method: "PUT",
		path: (a) => `/schema/collections/${a.collection}/fields/${a.fieldSlug}`,
		body: schemaFieldBody,
	},
	schema_delete_field: {
		method: "DELETE",
		path: (a) => `/schema/collections/${a.collection}/fields/${a.fieldSlug}`,
	},
	relation_list: {
		method: "GET",
		path: () => "/relations",
		query: (a) => {
			const query: Record<string, string> = {};
			if (a.collection) query.collection = String(a.collection);
			return query;
		},
	},
	relation_get: {
		method: "GET",
		path: (a) => `/relations/${encodeURIComponent(String(a.id))}`,
	},
	relation_create: {
		method: "POST",
		path: () => "/relations",
		body: (a) => ({
			slug: a.slug,
			parentCollection: a.parentCollection,
			childCollection: a.childCollection,
			parentLabel: a.parentLabel,
			parentLabelSingular: a.parentLabelSingular,
			childLabel: a.childLabel,
			childLabelSingular: a.childLabelSingular,
			maxChildrenPerParent: a.maxChildrenPerParent,
			maxParentsPerChild: a.maxParentsPerChild,
		}),
	},
	relation_update: {
		method: "PATCH",
		path: (a) => `/relations/${encodeURIComponent(String(a.id))}`,
		body: (a) => ({
			parentLabel: a.parentLabel,
			parentLabelSingular: a.parentLabelSingular,
			childLabel: a.childLabel,
			childLabelSingular: a.childLabelSingular,
			maxChildrenPerParent: a.maxChildrenPerParent,
			maxParentsPerChild: a.maxParentsPerChild,
		}),
	},
	relation_delete: {
		method: "DELETE",
		path: (a) => `/relations/${encodeURIComponent(String(a.id))}`,
	},
};
