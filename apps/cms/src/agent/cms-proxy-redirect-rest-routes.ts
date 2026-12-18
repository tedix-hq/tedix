import type { RestRoute } from "./cms-proxy-rest-types";

function definedFields(
	args: Record<string, unknown>,
	keys: readonly string[],
): Record<string, unknown> {
	return Object.fromEntries(
		keys
			.filter((key) => args[key] !== undefined)
			.map((key) => [key, args[key]]),
	);
}

function definedQuery(
	args: Record<string, unknown>,
	keys: readonly string[],
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(definedFields(args, keys)).map(([key, value]) => [
			key,
			String(value),
		]),
	);
}

export const REDIRECT_REST_ROUTES: Record<string, RestRoute> = {
	// Redirect rules and the 404 log; Emdash validates bodies and invalidates cached sources.
	list_redirects: {
		method: "GET",
		path: () => "/redirects",
		query: (a) =>
			definedQuery(a, [
				"search",
				"group",
				"enabled",
				"auto",
				"limit",
				"cursor",
			]),
	},
	get_redirect: {
		method: "GET",
		path: (a) => `/redirects/${encodeURIComponent(String(a.id))}`,
	},
	create_redirect: {
		method: "POST",
		path: () => "/redirects",
		body: (a) =>
			definedFields(a, [
				"source",
				"destination",
				"type",
				"enabled",
				"groupName",
			]),
	},
	update_redirect: {
		method: "PUT",
		path: (a) => `/redirects/${encodeURIComponent(String(a.id))}`,
		body: (a) =>
			definedFields(a, [
				"source",
				"destination",
				"type",
				"enabled",
				"groupName",
			]),
	},
	delete_redirect: {
		method: "DELETE",
		path: (a) => `/redirects/${encodeURIComponent(String(a.id))}`,
	},
	list_404_log: {
		method: "GET",
		path: () => "/redirects/404s",
		query: (a) => definedQuery(a, ["search", "limit", "cursor"]),
	},
	get_404_summary: {
		method: "GET",
		path: () => "/redirects/404s/summary",
		query: (a) => definedQuery(a, ["limit"]),
	},
};
