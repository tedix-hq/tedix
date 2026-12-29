import { OS_COPY } from "@/shared/os-copy";
import { isLocalSession } from "./local-inference";
import type { OsPage } from "./os-pages";
import { SETTINGS_PAGES } from "./os-settings-pages";

export const ADMIN_PAGES: readonly OsPage[] = [
	{
		id: "admin",
		path: "/admin",
		get label() {
			return OS_COPY.navigation.settings;
		},
		palette: true,
		settings: true,
		get description() {
			return isLocalSession()
				? "Manage Tedix and access on this Mac."
				: "Manage your organization, access and billing.";
		},
	},
	{
		id: "admin-billing",
		path: "/admin/billing",
		get label() {
			return OS_COPY.navigation.billing;
		},
		parentId: "admin",
		palette: true,
		settings: true,
	},
	{
		id: "admin-organization",
		path: "/admin/organization",
		label: "Organization profile",
		parentId: "admin",
		palette: true,
		settings: true,
	},
	{
		id: "admin-connections",
		path: "/admin/connections",
		get label() {
			return OS_COPY.navigation.connections;
		},
		palette: true,
		description: "Connect and manage the accounts your apps use.",
	},
	{
		id: "admin-runtime-profiles",
		path: "/admin/runtime-profiles",
		label: "Agent settings profiles",
		parentId: "admin",
		palette: true,
		settings: true,
	},
	{
		id: "admin-policy-packs",
		path: "/admin/policy-packs",
		label: "Rules for tedis",
		parentId: "admin",
		palette: true,
		settings: true,
	},
	{
		id: "admin-api-keys",
		path: "/admin/api-keys",
		label: "API keys",
		parentId: "admin",
		palette: true,
		settings: true,
	},
	{
		id: "admin-payments",
		path: "/admin/payments",
		label: "Agent payments",
		parentId: "admin",
		palette: true,
		settings: true,
	},
	{
		id: "admin-workspaces",
		path: "/admin/workspaces",
		label: "Inspect workspaces",
		parentId: "admin",
		palette: true,
		settings: true,
	},
	{
		id: "admin-workspace-inspection",
		path: "/admin/workspaces/$workspaceId",
		label: "Inspection",
		parentId: "admin-workspaces",
		settings: true,
	},
];

export const ACCOUNT_PAGES: readonly OsPage[] = [
	{ id: "account", path: "/account", label: "Account", breadcrumb: "section" },
	{
		id: "account-settings",
		path: "/account/settings",
		get label() {
			return SETTINGS_PAGES.preferences.label;
		},
		parentId: "account",
		palette: true,
		settings: true,
		description: "Choose your appearance and personal preferences.",
	},
	{
		id: "account-settings-section",
		path: "/account/settings/$section",
		label: "Settings",
		parentId: "account-settings",
		settings: true,
	},
	{
		id: "account-connections",
		path: "/account/connections",
		label: "My accounts",
		parentId: "admin-connections",
		palette: true,
		description: "Connect and manage the accounts only you use.",
		breadcrumb: "parent",
	},
	{
		id: "account-profile",
		path: "/account/profile",
		label: "Profile",
		parentId: "account",
		palette: true,
		settings: true,
	},
	{
		id: "account-authorizations",
		path: "/account/authorizations",
		label: "Authorizations",
		parentId: "account",
		palette: true,
		settings: true,
	},
	{
		id: "account-organizations",
		path: "/account/organizations",
		label: "Organizations",
		parentId: "account",
		palette: true,
	},
	{
		id: "account-onboarding",
		path: "/account/onboarding",
		label: "Onboarding",
		parentId: "account",
	},
];
