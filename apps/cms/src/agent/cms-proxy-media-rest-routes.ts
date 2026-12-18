import type { RestRoute } from "./cms-proxy-rest-types";

export const MEDIA_REST_ROUTES: Record<string, RestRoute> = {
	media_list: {
		method: "GET",
		path: () => "/media",
		query: (a) => {
			const q: Record<string, string> = {};
			if (a.mimeType) q.mimeType = String(a.mimeType);
			if (a.folderId) q.folderId = String(a.folderId);
			if (a.includeUsage === true) q.includeUsage = "1";
			if (a.limit) q.limit = String(a.limit);
			if (a.cursor) q.cursor = String(a.cursor);
			return q;
		},
	},
	media_create: {
		method: "POST",
		path: () => "/media",
		body: (a) => ({
			filename: a.filename,
			mimeType: a.mimeType,
			storageKey: a.storageKey,
			size: a.size,
			width: a.width,
			height: a.height,
			contentHash: a.contentHash,
			blurhash: a.blurhash,
			dominantColor: a.dominantColor,
		}),
	},
	media_get: {
		method: "GET",
		path: (a) => `/media/${encodeURIComponent(String(a.id))}`,
		query: (a) => {
			const q: Record<string, string> = {};
			if (a.includeUsage === true) q.includeUsage = "1";
			return q;
		},
	},
	media_usage_details: {
		method: "GET",
		path: (a) => `/media/${encodeURIComponent(String(a.id))}/usage`,
		query: (a) => {
			const q: Record<string, string> = {};
			if (a.limit) q.limit = String(a.limit);
			if (a.cursor) q.cursor = String(a.cursor);
			return q;
		},
	},
	media_update: {
		method: "PUT",
		path: (a) => `/media/${a.id}`,
		body: (a) => ({
			alt: a.alt,
			caption: a.caption,
			width: a.width,
			height: a.height,
			folderId: a.folderId,
		}),
	},
	media_delete: { method: "DELETE", path: (a) => `/media/${a.id}` },
	list_media_folders: {
		method: "GET",
		path: () => "/media/folders",
		query: (a) => {
			const q: Record<string, string> = {};
			if (a.limit) q.limit = String(a.limit);
			if (a.cursor) q.cursor = String(a.cursor);
			if (a.q) q.q = String(a.q);
			return q;
		},
	},
	get_media_folder: {
		method: "GET",
		path: (a) => `/media/folders/${encodeURIComponent(String(a.id))}`,
	},
	create_media_folder: {
		method: "POST",
		path: () => "/media/folders",
		body: (a) => ({ name: a.name }),
	},
	rename_media_folder: {
		method: "PUT",
		path: (a) => `/media/folders/${encodeURIComponent(String(a.id))}`,
		body: (a) => ({ name: a.name }),
	},
	delete_media_folder: {
		method: "DELETE",
		path: (a) => `/media/folders/${encodeURIComponent(String(a.id))}`,
	},
	media_usage_progress: {
		method: "GET",
		path: () => "/admin/media-usage/progress",
	},
	media_usage_collection_deletions: {
		method: "GET",
		path: () => "/admin/media-usage/collection-deletions",
		query: (a) => {
			const q: Record<string, string> = {};
			if (a.state) q.state = String(a.state);
			if (a.limit) q.limit = String(a.limit);
			if (a.cursor) q.cursor = String(a.cursor);
			return q;
		},
	},
	media_usage_activation: {
		method: "GET",
		path: () => "/admin/media-usage/activation",
	},
	media_usage_activate: {
		method: "POST",
		path: () => "/admin/media-usage/activation",
		body: (a) => ({ writersDrained: a.writersDrained }),
	},
	media_usage_progress_advance: {
		method: "POST",
		path: () => "/admin/media-usage/progress",
	},
	media_usage_repair: {
		method: "POST",
		path: () => "/admin/media-usage/repair",
		body: (a) =>
			a.scope === "collection"
				? { scope: "collection", collection: a.collection }
				: { scope: "all" },
	},
	// External provider browsing (Unsplash/Mux/Cloudinary/etc).
	media_providers_list: { method: "GET", path: () => "/media/providers" },
	media_providers_browse: {
		method: "GET",
		path: (a) => `/media/providers/${a.providerId}`,
		query: (a) => {
			const q: Record<string, string> = {};
			if (a.query) q.q = String(a.query);
			if (a.mimeType) q.mimeType = String(a.mimeType);
			if (a.limit) q.limit = String(a.limit);
			if (a.cursor) q.cursor = String(a.cursor);
			return q;
		},
	},
	media_search: {
		method: "GET",
		path: () => "/media",
		query: (a) => {
			const q: Record<string, string> = {};
			const query = a.q ?? a.query;
			if (query) q.q = String(query);
			if (a.mimeType) q.mimeType = String(a.mimeType);
			if (a.limit) q.limit = String(a.limit);
			if (a.cursor) q.cursor = String(a.cursor);
			return q;
		},
	},
};
