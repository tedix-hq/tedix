import type { OsSidebarPage } from "@tedix/api-contract/schemas/os-gadgets";
import * as z from "zod";

/** Sidebar pages an agent can open, with the filters each keeps in its address. */
const documents = new Map<string, { page: OsSidebarPage; search: string[] }>([
	["/computers", { page: "computers", search: [] }],
	["/computers/limits", { page: "computers", search: ["full", "resourceKey"] }],
	["/usage", { page: "usage", search: [] }],
]);

/** The sidebar page an agent may open at this address, or null. */
export function agentSidebarDocument(url: URL): OsSidebarPage | null {
	const document = documents.get(url.pathname);
	if (!document) return null;
	for (const key of url.searchParams.keys())
		if (!document.search.includes(key)) return null;
	return document.page;
}

/** The filters and open receipt Payments keeps in its address. */
const paymentsSearch = new Set([
	"hours",
	"status",
	"app",
	"tool",
	"tedi",
	"receipt",
]);

/** Whether an agent may open Payments at this address. */
export function agentPaymentsDocument(url: URL): boolean {
	if (url.pathname !== "/admin/payments") return false;
	for (const key of url.searchParams.keys())
		if (!paymentsSearch.has(key) || url.searchParams.getAll(key).length !== 1)
			return false;
	return true;
}

/**
 * Settings > Connected agents. An agent sees only the organization's
 * verification fixtures there, never its real agents.
 */
export function agentConnectedAgentsDocument(url: URL): boolean {
	return url.pathname === "/account/settings/connected-agents" && !url.search;
}

/** The Members tab's page and filters, each named once. */
const teamSearch: Record<string, (value: string) => boolean> = {
	tab: (value) => value === "members",
	page: (value) => /^[1-9][0-9]{0,3}$/.test(value),
	role: (value) => /^[a-z_]{1,32}$/.test(value),
	status: (value) => /^[a-z_]{1,32}$/.test(value),
};

/**
 * Team, read-only: an agent sees only the Members tab, and each member's
 * View access dialog with the scopes their permissions grant.
 */
export function agentTeamDocument(url: URL): boolean {
	if (url.pathname !== "/team") return false;
	for (const [key, value] of url.searchParams)
		if (!teamSearch[key]?.(value) || url.searchParams.getAll(key).length !== 1)
			return false;
	return true;
}

export function agentBillingDocument(url: URL): boolean {
	return (
		url.pathname === "/admin/billing" &&
		(!url.search || url.search === "?tab=overview")
	);
}

const uuid = z.uuid();
const appFixture = z.strictObject({
	organizationId: uuid,
	appId: uuid,
	adapterIds: z.array(z.string().min(1)).min(1).max(50),
	secretIds: z.array(uuid).min(1).max(50),
});
export type AgentAppFixture = z.infer<typeof appFixture>;

export function parseAgentAppFixture(value: string | undefined) {
	try {
		return value ? appFixture.parse(JSON.parse(value)) : null;
	} catch {
		return null;
	}
}

export function agentAppDocument(url: URL, fixture: AgentAppFixture | null) {
	return fixture &&
		!url.search &&
		(url.pathname === `/apps/${fixture.appId}/settings` ||
			url.pathname === `/apps/${fixture.appId}/tools`)
		? { appId: fixture.appId }
		: null;
}

const workspaceDocument = /^\/workspace\/([^/]+)$/;
const workspaceSearch: Record<string, (value: string) => boolean> = {
	pane: (value) => value === "work",
	workView: (value) => ["list", "board", "timeline"].includes(value),
	workProject: (value) => uuid.safeParse(value).success,
};

/**
 * The Workspace whose Work panel an agent may open at this address, or null.
 * Only the Work panel opens: its view and one linked project may be named.
 */
export function agentWorkspaceDocument(url: URL): string | null {
	const id = workspaceDocument.exec(url.pathname)?.[1];
	if (!id || !uuid.safeParse(id).success) return null;
	if (url.searchParams.get("pane") !== "work") return null;
	for (const [key, value] of url.searchParams) {
		const allowed = workspaceSearch[key];
		if (!allowed?.(value) || url.searchParams.getAll(key).length !== 1)
			return null;
	}
	return id.toLowerCase();
}

/** A page an agent may open through the read-only gateway. */
export type AgentPageDocument =
	| { sidebar: OsSidebarPage }
	| { workspaceId: string }
	| { billing: true }
	| { payments: true }
	| { connectedAgents: true }
	| { team: true }
	| { appId: string };
