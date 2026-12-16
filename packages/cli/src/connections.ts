import {
	isStaleAccount,
	OrganizationAccountAccessSchema,
	type OrganizationAccountAccessRow,
	STALE_ACCOUNT_DAYS,
} from "@tedix/api-contract/schemas/connection-account-access";
import * as z from "zod";
import { errorText } from "./format-trace-inspect";
import {
	callGatewayTool,
	readGatewayProjection,
	type GatewayProjectionClient,
} from "./gateway-projection";
import { parseServerResponse } from "./server-response";

export interface ConnectionsContext {
	client: GatewayProjectionClient;
	json: boolean;
	staleAccounts?: boolean;
	positionals: string[];
}

export function connectionsUsage(): string {
	return [
		"tedix connections — connected apps and accounts",
		"",
		"  tedix connections list [--json]",
		"        Show each app, account, status, how many apps use it and when it was last used.",
		"        Lists what Tedix OS shows at /account/connections for the signed-in person.",
		"",
		"  tedix connections accounts [--stale] [--json]",
		"  List connected accounts, last recorded use, and agent and skill access. Requires connection administration.",
		`  --stale  Show accounts with no recorded use or last used more than ${STALE_ACCOUNT_DAYS} days ago.`,
		"  --json   Print account rows with agent and skill IDs and grant details.",
	].join("\n");
}

/** The row fields the list needs; the rest stays in the gateway sandbox. */
interface OverviewRow {
	provider: { appId: string; name: string; connectionType?: string };
	accountState: string;
	accountEmail?: string | null;
	instanceLabel?: string;
	connectionInstanceId?: string;
	connection: { status: string } | null;
	capabilities?: { verified?: boolean; state?: string }[];
	references?: {
		appId: string;
		upstreamHealth?: { lastSuccessAt?: string | null };
	}[];
	referencesComplete: boolean;
}

export interface ConnectionListEntry {
	app: string;
	appId: string;
	account: string;
	connectionInstanceId: string | null;
	status: string;
	usedByApps: number;
	usedByAppsComplete: boolean;
	lastUsedAt: string | null;
}

const PAGE = 100;

/** Same wording as the Tedix OS accounts list; null means not connected. */
function statusLabel(row: OverviewRow): string | null {
	const apiKey = row.provider.connectionType === "api_key";
	if (row.accountState === "unknown" || row.accountState === "restricted")
		return "Status not checked";
	if (row.accountState === "expired" || row.connection?.status === "expired")
		return apiKey ? "Key stopped working" : "Sign-in expired";
	if (row.connection?.status === "reconnect_needed") return "Sign-in required";
	if (row.connection?.status === "revoked") return "Access revoked";
	if (row.accountState === "present" && row.connection) {
		const limited = (row.capabilities ?? []).some(
			(capability) =>
				capability.verified &&
				(capability.state === "not_configured" ||
					capability.state === "needs_reauth"),
		);
		return limited ? "Connected · Limited access" : "Connected";
	}
	if (row.connectionInstanceId) return "Sign-in not finished";
	return null;
}

function friendlyName(name: string): string {
	if (/^Microsoft Graph Calendar(?: OAuth)?$/i.test(name))
		return "Outlook Calendar";
	if (/^Microsoft Graph Mail(?: OAuth)?$/i.test(name)) return "Outlook Mail";
	if (/^Google Gmail(?: OAuth)?$/i.test(name)) return "Gmail";
	return name.replace(/ OAuth$/i, "");
}

/** Accounts the person has; apps they could still connect are left out, as in OS. */
export function summarizeConnections(
	rows: readonly OverviewRow[],
): ConnectionListEntry[] {
	const entries: ConnectionListEntry[] = [];
	for (const row of rows) {
		const status = statusLabel(row);
		if (status === null) continue;
		const references = row.references ?? [];
		const times = references
			.map((reference) => reference.upstreamHealth?.lastSuccessAt)
			.filter((time): time is string => typeof time === "string")
			.sort();
		entries.push({
			app: friendlyName(row.provider.name),
			appId: row.provider.appId,
			account:
				row.accountEmail?.trim() ||
				row.instanceLabel?.trim() ||
				"Default account",
			connectionInstanceId: row.connectionInstanceId ?? null,
			status,
			usedByApps: new Set(references.map((reference) => reference.appId)).size,
			usedByAppsComplete: row.referencesComplete,
			lastUsedAt: times.at(-1) ?? null,
		});
	}
	const rank = (status: string) =>
		status === "Connected" ? 1 : status === "Status not checked" ? 2 : 0;
	return entries.sort(
		(a, b) =>
			rank(a.status) - rank(b.status) ||
			a.app.localeCompare(b.app) ||
			a.account.localeCompare(b.account),
	);
}

function renderConnections(entries: readonly ConnectionListEntry[]): string {
	if (!entries.length) return "No connected apps.";
	const headers = ["App", "Account", "Status", "Used by", "Last used"];
	const rows = entries.map((entry) => [
		entry.app,
		entry.account,
		entry.status,
		entry.usedByAppsComplete
			? `${entry.usedByApps} ${entry.usedByApps === 1 ? "app" : "apps"}`
			: entry.usedByApps
				? `${entry.usedByApps}+ apps`
				: "unknown",
		entry.lastUsedAt ?? "—",
	]);
	const widths = headers.map((header, i) =>
		Math.max(header.length, ...rows.map((row) => row[i]?.length ?? 0)),
	);
	return [headers, ...rows]
		.map((row) =>
			row
				.map((cell, i) => cell.padEnd(widths[i] ?? 0))
				.join("  ")
				.trimEnd(),
		)
		.join("\n");
}

const ROW_FIELDS = [
	"provider",
	"accountState",
	"accountEmail",
	"instanceLabel",
	"connectionInstanceId",
	"connection",
	"capabilities",
	"references",
	"referencesComplete",
] as const;

async function readPersonalRows(
	client: GatewayProjectionClient,
): Promise<OverviewRow[]> {
	const rows: OverviewRow[] = [];
	for (let offset = 0; ; offset += PAGE) {
		const page = (await readGatewayProjection(
			client,
			"connections.get_connections_overview",
			{ scope: "personal", q: "", status: "all", limit: PAGE, offset },
			ROW_FIELDS,
			"rows",
		)) as { rows?: OverviewRow[]; hasMore?: boolean } | null;
		if (!Array.isArray(page?.rows)) {
			throw new Error(
				"The gateway returned an unexpected connections overview",
			);
		}
		rows.push(...page.rows);
		if (!page.hasMore || !page.rows.length) return rows;
	}
}

export async function runConnectionsCommand(
	ctx: ConnectionsContext,
): Promise<number> {
	const [verb = "list", extra] = ctx.positionals;
	if ((verb !== "list" && verb !== "accounts") || extra !== undefined) {
		console.error(connectionsUsage());
		return 2;
	}
	try {
		if (verb === "accounts") {
			console.log(await runConnectionsAccounts(ctx.client, ctx));
			return 0;
		}
		const entries = summarizeConnections(await readPersonalRows(ctx.client));
		console.log(
			ctx.json
				? JSON.stringify({ connections: entries }, null, 2)
				: renderConnections(entries),
		);
		return 0;
	} catch (error) {
		console.error(errorText(error));
		return 1;
	}
}

const ACCOUNT_PAGE_SIZE = 20;
const NAME_BATCH_SIZE = 8;
const agentName = z.object({
	name: z.string(),
	displayName: z.string().nullish(),
});
const skillName = z.object({
	entry: z.object({ title: z.string() }),
});

async function readNames(
	ids: Set<string>,
	read: (id: string) => Promise<string>,
) {
	const names = new Map<string, string>();
	const uniqueIds = [...ids];
	for (let offset = 0; offset < uniqueIds.length; offset += NAME_BATCH_SIZE) {
		await Promise.allSettled(
			uniqueIds.slice(offset, offset + NAME_BATCH_SIZE).map(async (id) => {
				names.set(id, await read(id));
			}),
		);
	}
	return names;
}

function renderAccounts(
	accounts: OrganizationAccountAccessRow[],
	agents: ReadonlyMap<string, string>,
	skills: ReadonlyMap<string, string>,
): string {
	const agent = (id: string) => `Agent ${agents.get(id) ?? id}`;
	const skill = (id: string, revision: number) =>
		`Skill ${skills.get(id) ?? id} (revision ${revision})`;
	const policyLabel = (
		policy: OrganizationAccountAccessRow["providerGrants"],
	) => {
		if (policy.mode === "all") return "Everyone in the organization";
		const users = [
			...policy.tediIds.map(agent),
			...policy.skills.map(({ id, revision }) => skill(id, revision)),
		];
		return users.join(", ") || "No agents or skills";
	};
	return accounts
		.map((row) => {
			const name = [row.providerId, row.label, row.accountId ?? row.ownerUserId]
				.filter(Boolean)
				.join(" · ");
			const lines = [
				`${name} (${row.ownerClass})`,
				`  Last used: ${row.lastUsedAt ?? "No recorded use"}`,
				`  Provider access: ${policyLabel(row.providerGrants)}`,
			];
			if (row.accountGrants)
				lines.push(
					`  Account access (also required): ${policyLabel(row.accountGrants)}`,
				);
			for (const consent of row.resourceConsents)
				lines.push(
					`  Resource consent: ${agent(consent.tediId)} · ${skill(consent.skillId, consent.skillRevision)} (expires ${consent.expiresAt})`,
				);
			return lines.join("\n");
		})
		.join("\n\n");
}

async function runConnectionsAccounts(
	client: GatewayProjectionClient,
	options: { json: boolean; staleAccounts?: boolean },
	now = new Date(),
): Promise<string> {
	const accounts: OrganizationAccountAccessRow[] = [];
	let organizationId: string | undefined;
	let verificationComplete = true;
	for (let offset = 0; ; offset += ACCOUNT_PAGE_SIZE) {
		const page = parseServerResponse(
			OrganizationAccountAccessSchema,
			await callGatewayTool(
				client,
				"connections.list_organization_account_access",
				{
					limit: ACCOUNT_PAGE_SIZE,
					offset,
				},
			),
			"The connected accounts response",
		);
		organizationId ??= page.organizationId;
		if (organizationId !== page.organizationId)
			throw new Error(
				"The organization changed while reading connected accounts.",
			);
		verificationComplete &&= page.verificationComplete;
		accounts.push(
			...page.accounts.filter(
				(row) => !options.staleAccounts || isStaleAccount(row.lastUsedAt, now),
			),
		);
		if (!page.hasMore) break;
		if (page.accounts.length !== ACCOUNT_PAGE_SIZE)
			throw new Error(
				"The gateway returned an incomplete connected accounts page.",
			);
	}
	if (options.json)
		return JSON.stringify(
			{ organizationId, accounts, verificationComplete },
			null,
			2,
		);

	const agentIds = new Set<string>();
	const skillIds = new Set<string>();
	for (const row of accounts) {
		for (const policy of [row.providerGrants, row.accountGrants]) {
			if (policy?.mode !== "selected") continue;
			for (const id of policy.tediIds) agentIds.add(id);
			for (const { id } of policy.skills) skillIds.add(id);
		}
		for (const consent of row.resourceConsents) {
			agentIds.add(consent.tediId);
			skillIds.add(consent.skillId);
		}
	}
	const [agents, skills] = await Promise.all([
		readNames(agentIds, async (tediId) => {
			const agent = agentName.parse(
				await callGatewayTool(client, "tedis.get_tedi", {
					tediId,
					_fields: ["name", "displayName"],
				}),
			);
			return agent.displayName || agent.name;
		}),
		readNames(skillIds, async (id) => {
			const skill = skillName.parse(
				await callGatewayTool(client, "skills.get_skills", {
					id,
					_fields: ["entry.title"],
				}),
			);
			return skill.entry.title;
		}),
	]);
	if (agents.size !== agentIds.size || skills.size !== skillIds.size)
		console.error("Showing IDs where agent or skill names could not be read.");
	if (!verificationComplete)
		console.error(
			"The gateway could only verify part of the account inventory.",
		);
	if (!accounts.length)
		return options.staleAccounts
			? "No stale accounts found."
			: "No connected accounts found.";
	return renderAccounts(accounts, agents, skills);
}
