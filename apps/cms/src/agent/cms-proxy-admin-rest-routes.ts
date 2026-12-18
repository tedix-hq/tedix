import type { RestRoute } from "./cms-proxy-rest-types";

export const ADMIN_REST_ROUTES: Record<string, RestRoute> = {
	complete_existing_setup: {
		method: "POST",
		path: () => "/tedix/complete-existing-setup",
		body: () => ({}),
	},
	settings_get: { method: "GET", path: () => "/settings" },
	settings_update: { method: "POST", path: () => "/settings", body: (a) => a },
	// Manifest / plugins
	manifest_get: { method: "GET", path: () => "/manifest" },
	plugin_list: { method: "GET", path: () => "/admin/plugins" },
	plugin_get: {
		method: "GET",
		path: (a) => `/admin/plugins/${encodeURIComponent(String(a.id))}`,
	},
	plugin_enable: {
		method: "POST",
		path: (a) => `/admin/plugins/${encodeURIComponent(String(a.id))}/enable`,
	},
	plugin_disable: {
		method: "POST",
		path: (a) => `/admin/plugins/${encodeURIComponent(String(a.id))}/disable`,
	},
	list_forms: {
		method: "POST",
		path: () => "/plugins/emdash-forms/forms/list",
		body: (a) => a,
	},
	create_form: {
		method: "POST",
		path: () => "/plugins/emdash-forms/forms/create",
		body: (a) => a,
	},
	update_form: {
		method: "POST",
		path: () => "/plugins/emdash-forms/forms/update",
		body: (a) => a,
	},
	list_form_submissions: {
		method: "POST",
		path: () => "/plugins/emdash-forms/submissions/list",
		body: (a) => a,
	},
	get_form_submission: {
		method: "POST",
		path: () => "/plugins/emdash-forms/submissions/get",
		body: (a) => a,
	},
	set_plugin_mcp: {
		method: "PUT",
		path: (a) => `/admin/plugins/${encodeURIComponent(String(a.id))}/mcp`,
		body: (a) => ({ enabled: a.enabled }),
	},
	plugin_settings_get: {
		method: "GET",
		path: (a) => `/admin/plugins/${encodeURIComponent(String(a.id))}/settings`,
	},
	plugin_settings_update: {
		method: "PUT",
		path: (a) => `/admin/plugins/${encodeURIComponent(String(a.id))}/settings`,
		body: (a) => ({ values: a.values }),
	},
	plugin_updates: { method: "GET", path: () => "/admin/plugins/updates" },
	plugin_verify: {
		method: "POST",
		path: () => "/admin/plugins/registry/verify",
		body: (a) => ({ did: a.did, slug: a.slug, version: a.version }),
	},
	plugin_install: {
		method: "POST",
		path: () => "/admin/plugins/registry/install",
		body: (a) => ({
			did: a.did,
			slug: a.slug,
			version: a.version,
			acknowledgedDeclaredAccess: a.acknowledgedDeclaredAccess,
			acknowledgedMcpTools: a.acknowledgedMcpTools,
			acknowledgedPublicRoutes: a.acknowledgedPublicRoutes,
			acknowledgedProfileCid: a.acknowledgedProfileCid,
			acknowledgedReleaseCid: a.acknowledgedReleaseCid,
		}),
	},
	plugin_update: {
		method: "POST",
		path: (a) => {
			const encoded = encodeURIComponent(String(a.id));
			return a.source === "marketplace"
				? `/admin/plugins/${encoded}/update`
				: `/admin/plugins/registry/${encoded}/update`;
		},
		body: (a) => ({
			version: a.version,
			confirmCapabilityChanges: a.confirmCapabilityChanges,
			confirmRouteVisibilityChanges: a.confirmRouteVisibilityChanges,
		}),
	},
	plugin_uninstall: {
		method: "POST",
		path: (a) => {
			const encoded = encodeURIComponent(String(a.id));
			return a.source === "marketplace"
				? `/admin/plugins/${encoded}/uninstall`
				: `/admin/plugins/registry/${encoded}/uninstall`;
		},
		body: (a) => ({
			deleteData: a.deleteData,
		}),
	},
};
