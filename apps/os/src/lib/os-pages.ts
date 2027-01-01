import { OS_COPY } from "@/shared/os-copy";
import { ACCOUNT_PAGES, ADMIN_PAGES } from "./os-settings-route-pages";
import {
	OS_SETTINGS_NAVIGATION,
	OS_SURFACES,
	type OsSurfaceId,
} from "./os-surfaces";

export type OsPage = Readonly<{
	id: string;
	path: `/${string}`;
	label: string;
	parentId?: string;
	palette?: true;
	settings?: true;
	description?: string;
	surfaceId?: OsSurfaceId;
	titleKey?: "output" | "skill" | "app" | "catalogApp" | "workspace" | "site";
	// Existing resource tabs, Work views and tedi tabs keep their parent crumb.
	breadcrumb?: "parent" | "section";
}>;

export const OS_PAGES: readonly OsPage[] = [
	...OS_SURFACES.map((surface): OsPage => ({
		id: surface.id,
		path: surface.path,
		get label() {
			return surface.label;
		},
		get description() {
			return surface.description;
		},
		surfaceId: surface.id,
		palette: true,
		...(OS_SETTINGS_NAVIGATION.some((item) => item.id === surface.id)
			? { parentId: "admin", settings: true as const }
			: {}),
	})),
	...ADMIN_PAGES,
	{
		id: "inbox",
		path: "/inbox",
		get label() {
			return OS_COPY.navigation.inbox;
		},
		palette: true,
		description:
			"What needs you, then new chat messages and changed files in your workspaces.",
	},
	{
		id: "computers-limits",
		path: "/computers/limits",
		label: "Limits",
		parentId: "computers",
		palette: true,
		description: "Shared limits and which of them are full.",
	},
	{
		id: "usage-budgets",
		path: "/usage/budgets",
		label: "Budgets",
		parentId: "compute",
		palette: true,
		settings: true,
		description: "What each budget has spent and how much is left.",
	},
	{
		id: "usage-details",
		path: "/usage/details",
		label: "Details",
		parentId: "compute",
		settings: true,
	},
	...ACCOUNT_PAGES,
	{
		id: "tedi",
		path: "/team/$tediId",
		label: "Tedi",
		parentId: "team",
		breadcrumb: "parent",
	},
	{
		id: "team-new",
		path: "/team/new",
		label: "New tedi",
		parentId: "team",
		palette: true,
		breadcrumb: "parent",
	},
	{
		id: "tedi-authority",
		path: "/team/$tediId/authority",
		label: "Permissions",
		parentId: "tedi",
		palette: true,
		breadcrumb: "parent",
	},
	{
		id: "tedi-learning",
		path: "/team/$tediId/learning",
		label: "Learning",
		parentId: "tedi",
		palette: true,
		breadcrumb: "parent",
	},
	{
		id: "tedi-mailbox",
		path: "/team/$tediId/mailbox",
		label: "Email",
		parentId: "tedi",
		palette: true,
		breadcrumb: "parent",
	},
	{
		id: "tedi-memory",
		path: "/team/$tediId/memory",
		label: "Memory",
		parentId: "tedi",
		palette: true,
		breadcrumb: "parent",
	},
	{
		id: "tedi-settings",
		path: "/team/$tediId/settings",
		label: "Settings",
		parentId: "tedi",
		palette: true,
		breadcrumb: "parent",
	},
	{
		id: "tedi-telemetry",
		path: "/team/$tediId/telemetry",
		label: "Tool use",
		parentId: "tedi",
		palette: true,
		breadcrumb: "parent",
	},
	{
		id: "output",
		path: "/outputs/$outputId",
		label: "Document",
		parentId: "outputs",
		titleKey: "output",
	},
	{
		id: "skill",
		path: "/skills/$skillId",
		label: "Skill",
		parentId: "skills",
		titleKey: "skill",
	},
	{
		id: "site",
		path: "/sites/$siteId",
		label: "Website",
		parentId: "sites",
		titleKey: "site",
	},
	{
		id: "app",
		path: "/apps/$appId",
		label: "App",
		parentId: "gateways",
		titleKey: "app",
	},
	{
		id: "workspace",
		path: "/workspace/$workspaceId",
		label: "Workspace",
		parentId: "workspaces",
		titleKey: "workspace",
	},
	{
		id: "explore-apps",
		path: "/explore/apps",
		label: "Browse integrations",
		palette: true,
	},
	{
		id: "explore-app",
		path: "/explore/apps/$slug",
		label: "App",
		parentId: "explore-apps",
		titleKey: "catalogApp",
	},
	{
		id: "home",
		path: "/",
		get label() {
			return OS_COPY.navigation.home;
		},
		palette: true,
		description: "Search, pick up recent work and see what needs you.",
	},
	{ id: "shared", path: "/shared", label: "Shared" },
	{ id: "guest", path: "/guest", label: "Shared app" },
	{ id: "share-link", path: "/s/$id", label: "Shared link" },
	{ id: "share-link-titled", path: "/s/$id/$slug", label: "Shared link" },
	{
		id: "blueprint-landing",
		path: "/blueprint/$blueprintId",
		label: "Shared template",
	},
	{
		id: "shared-workspace",
		path: "/shared/workspace/$workspaceId",
		label: "Shared workspace",
	},
	{ id: "login", path: "/login", label: "Sign in" },
	{ id: "invite", path: "/invite", label: "Invitation" },
	{ id: "cli-login", path: "/cli/login", label: "CLI sign in" },
	{
		id: "desktop-sign-in",
		path: "/desktop-sign-in",
		label: "Desktop app sign in",
	},
	{
		id: "oauth-consent",
		path: "/oauth/consent",
		label: "Authorize application",
	},
	{ id: "oauth-callback", path: "/oauth/callback", label: "Authorization" },
	{
		id: "oauth-desktop",
		path: "/oauth/desktop",
		label: "Desktop connection",
	},
	{
		id: "app-analytics",
		path: "/apps/$appId/analytics",
		label: "Analytics",
		parentId: "app",
		breadcrumb: "parent",
	},
	{
		id: "app-content",
		path: "/apps/$appId/content",
		label: "Content",
		parentId: "app",
		breadcrumb: "parent",
	},
	{
		id: "app-settings",
		path: "/apps/$appId/settings",
		label: "Settings",
		parentId: "app",
		breadcrumb: "parent",
	},
	{
		id: "app-tools",
		path: "/apps/$appId/tools",
		label: "Tools",
		parentId: "app",
		breadcrumb: "parent",
	},
	{
		id: "skill-runs",
		path: "/skills/$skillId/runs",
		label: "Runs",
		parentId: "skill",
		breadcrumb: "parent",
	},
	{
		id: "skill-settings",
		path: "/skills/$skillId/settings",
		label: "Settings",
		parentId: "skill",
		breadcrumb: "parent",
	},
	{
		id: "skill-source",
		path: "/skills/$skillId/source",
		label: "Source",
		parentId: "skill",
		breadcrumb: "parent",
	},
	{
		id: "skill-versions",
		path: "/skills/$skillId/versions",
		label: "Versions",
		parentId: "skill",
		breadcrumb: "parent",
	},
	{
		id: "work-cases-detail",
		path: "/work/cases/$caseId",
		label: "Work group",
		parentId: "work",
		breadcrumb: "parent",
	},
	{
		id: "work-executions-detail",
		path: "/work/executions/$runId",
		label: "Run",
		parentId: "work",
		breadcrumb: "parent",
	},
	{
		id: "work-interactions-detail",
		path: "/work/interactions/$requestId",
		label: "Needs you",
		parentId: "work",
		breadcrumb: "parent",
	},
	{
		id: "work-items-detail",
		path: "/work/items/$workItemId",
		label: "Items",
		parentId: "work",
		breadcrumb: "parent",
	},
	{
		id: "work-projects-detail",
		path: "/work/projects/$projectId",
		label: "Projects",
		parentId: "work",
		breadcrumb: "parent",
	},
	{
		id: "work-runs-detail",
		path: "/work/runs/$runId",
		label: "Runs",
		parentId: "work",
		breadcrumb: "parent",
	},
];
