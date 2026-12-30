import { asRecord } from "./is-record";

// Reports come from browsers. Even an exception name or a failure site can be
// arbitrary text; return only labels known to the reader.
const errorNames = new Set(
	"Error TypeError SyntaxError RangeError ReferenceError AggregateError DOMException AbortError TimeoutError NetworkError ORPCError ZodError".split(
		" ",
	),
);
const components = new Set([
	"browser.window-error",
	"browser.unhandled-rejection",
	"os.session-status",
	"os.route-boundary",
	"os.route-pending-stall",
	"widget.renderer",
	"widget.lifecycle",
	"widget.initialization",
	"widget.initialization.context",
	"widget.initialization.organization",
	"collab.session",
	"collab.socket-open",
]);
const routes = [
	"/",
	"/guest",
	"/guest-chat",
	"/invite",
	"/login",
	"/desktop-sign-in",
	"/oauth/desktop",
	"/oauth/consent",
	"/oauth/callback",
	"/cli/login",
	"/blueprint/:id",
	"/s/:id",
	"/s/:id/:slug",
	"/shared",
	"/shared/workspace/:id",
	"/account",
	"/account/authorizations",
	"/account/onboarding",
	"/account/organizations",
	"/account/profile",
	"/account/connections",
	"/account/settings",
	"/account/settings/:section",
	"/admin",
	"/admin/api-keys",
	"/admin/billing",
	"/admin/connections",
	"/admin/organization",
	"/admin/payments",
	"/admin/policy-packs",
	"/admin/runtime-profiles",
	"/admin/workspaces",
	"/admin/workspaces/:id",
	"/apps",
	"/apps/:id",
	"/apps/:id/analytics",
	"/apps/:id/content",
	"/apps/:id/settings",
	"/apps/:id/tools",
	"/explore/apps",
	"/explore/apps/:slug",
	"/audit",
	"/blueprints",
	"/brain",
	"/chat",
	"/inbox",
	"/install",
	"/outputs",
	"/outputs/:id",
	"/skills",
	"/skills/:id",
	"/skills/:id/runs",
	"/skills/:id/settings",
	"/skills/:id/source",
	"/skills/:id/versions",
	"/sites",
	"/sites/:id",
	"/team",
	"/team/new",
	"/team/:id",
	"/team/:id/authority",
	"/team/:id/learning",
	"/team/:id/mailbox",
	"/team/:id/memory",
	"/team/:id/settings",
	"/team/:id/telemetry",
	"/widget",
	"/work",
	"/work/cases/:id",
	"/work/executions/:id",
	"/work/interactions/:id",
	"/work/items/:id",
	"/work/projects/:id",
	"/work/runs/:id",
	"/workspaces",
	"/workspace/:id",
].map((pattern) => ({
	pattern,
	match: new RegExp(`^${pattern.replace(/:\w+/g, "[^/]+")}/?$`),
}));

export function osClientErrorLogFields(source: Record<string, unknown>) {
	const report = asRecord(source.report);
	const name = asRecord(report?.exception)?.type;
	const site = report?.failureSite;
	const url =
		typeof report?.pageLocation === "string"
			? URL.parse(report.pageLocation)
			: null;
	const path =
		url && ["http:", "https:"].includes(url.protocol) ? url.pathname : null;
	return {
		errorName:
			typeof name === "string" && errorNames.has(name) ? name : "unknown",
		component:
			typeof site === "string" && components.has(site) ? site : "unknown",
		route:
			routes.find(({ match }) => path && match.test(path))?.pattern ??
			"unknown",
		deployedSha:
			typeof source.deployedSha === "string" &&
			/^[0-9a-f]{40}$/.test(source.deployedSha)
				? source.deployedSha
				: "unknown",
	};
}
