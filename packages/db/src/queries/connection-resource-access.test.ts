import { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { afterEach, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { apps } from "../schema/apps";
import { appTools } from "../schema/tools";
import { policyPacks } from "../schema/control-plane";
import { organizations } from "../schema/organizations";
import { connectionInstances } from "../schema/connection-instances";
import { providerInstallations } from "../schema/provider-installations";
import { skillEntries } from "../schema/cognitive";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import {
	filterAppConnectionResourceTools,
	filterAppConnectionResourceToolsForApps,
} from "./app-connection-resource-access";
import { getAggregateConnectionSourceTool } from "./app-aggregate-sources";
import { resolveSkillMcpAppBindings } from "./cognitive/skill-mcp-content-bindings";
import {
	getOrganizationConnectionAllowedResources,
	setOrganizationConnectionAllowedResources,
} from "./connection-instances";

const databases: DatabaseSync[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
});
const policy = [
	{ resourceType: "github_repository" as const, resourceId: "example/repo-x" },
];

async function fixture(options?: Parameters<typeof createD1Facade>[1]) {
	const sqlite = new DatabaseSync(":memory:");
	databases.push(sqlite);
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		schemaDdl(
			apps,
			appTools,
			organizations,
			connectionInstances,
			providerInstallations,
			policyPacks,
			skillEntries,
		),
	);
	const db = createDbClient(createD1Facade(sqlite, options));
	await db.insert(organizations).values([
		{ id: "org-a", name: "Example", slug: "example" },
		{ id: "org-b", name: "Other", slug: "other" },
	]);
	const [app] = await db
		.insert(apps)
		.values({
			id: "github-app",
			slug: "github",
			name: "GitHub",
			organizationId: "org-a",
			metadata: {
				mcpConfig: {
					connectionProviderId: "github",
					connectionScope: "tenant",
				},
			},
		})
		.returning();
	for (const mcpToolName of ["issue_write", "transfer_issue"])
		await db.insert(appTools).values({
			id: mcpToolName,
			appId: app!.id,
			toolId: mcpToolName,
			title: mcpToolName,
			toolTypeId: "mcp",
			enabled: true,
			config: {
				transport: "mcp",
				mcpServerUrl: "https://api.githubcopilot.com/mcp/",
				mcpToolName,
				auth: { type: "connection", connectionId: "github" },
			},
			createdAt: "now",
			updatedAt: "now",
		});
	return { db, app: app!, tools: await db.select().from(appTools) };
}

it("persists exact provider limits without affecting other providers or tenants", async () => {
	const { db } = await fixture();
	await setOrganizationConnectionAllowedResources(
		db,
		"org-a",
		"github",
		policy,
	);
	await setOrganizationConnectionAllowedResources(
		db,
		"org-a",
		'github".other',
		[],
	);
	expect(
		await getOrganizationConnectionAllowedResources(db, "org-a", "github"),
	).toEqual(policy);
	expect(
		await getOrganizationConnectionAllowedResources(
			db,
			"org-a",
			'github".other',
		),
	).toEqual([]);
	expect(
		await getOrganizationConnectionAllowedResources(db, "org-b", "github"),
	).toBeNull();
	expect(
		await getOrganizationConnectionAllowedResources(db, "org-a", "other"),
	).toBeNull();
	await setOrganizationConnectionAllowedResources(db, "org-a", "github", []);
	expect(
		await getOrganizationConnectionAllowedResources(db, "org-a", "github"),
	).toEqual([]);
});

it("uses one decision for discovery and skill binding and observes revocation", async () => {
	const { db, app, tools } = await fixture();
	await setOrganizationConnectionAllowedResources(
		db,
		"org-a",
		"github",
		policy,
	);
	expect(
		(await filterAppConnectionResourceTools(db, app, tools)).map(
			(t) => t.toolId,
		),
	).toEqual(["issue_write"]);
	const content = (method: string) =>
		`---\nname: update\ncapabilities:\n  mcp:\n    github: [${method}]\n---\nUpdate the repository.`;
	expect(
		await resolveSkillMcpAppBindings(db, {
			organizationId: "org-a",
			content: content("issue_write"),
		}),
	).toEqual({ github: app.id });
	await expect(
		resolveSkillMcpAppBindings(db, {
			organizationId: "org-a",
			content: content("transfer_issue"),
		}),
	).rejects.toThrow("Connection resource limits");
	await setOrganizationConnectionAllowedResources(db, "org-a", "github", []);
	expect(await filterAppConnectionResourceTools(db, app, tools)).toEqual([]);
	await expect(
		resolveSkillMcpAppBindings(db, {
			organizationId: "org-a",
			content: content("issue_write"),
		}),
	).rejects.toThrow("Connection resource limits");
});

it("batches connection-resource reads across apps in one organization", async () => {
	let prepares = 0;
	const { db, app, tools } = await fixture({
		onPrepare: () => {
			prepares += 1;
		},
	});
	const [secondApp] = await db
		.insert(apps)
		.values({
			id: "github-app-2",
			slug: "github-2",
			name: "GitHub 2",
			organizationId: "org-a",
			metadata: app.metadata,
		})
		.returning();
	for (const mcpToolName of ["issue_write", "transfer_issue"])
		await db.insert(appTools).values({
			id: `second-${mcpToolName}`,
			appId: secondApp!.id,
			toolId: mcpToolName,
			title: mcpToolName,
			toolTypeId: "mcp",
			enabled: true,
			config: {
				transport: "mcp",
				mcpServerUrl: "https://api.githubcopilot.com/mcp/",
				mcpToolName,
				auth: { type: "connection", connectionId: "github" },
			},
			createdAt: "now",
			updatedAt: "now",
		});
	const secondTools = await db
		.select()
		.from(appTools)
		.where(eq(appTools.appId, secondApp!.id));
	await setOrganizationConnectionAllowedResources(
		db,
		"org-a",
		"github",
		policy,
	);

	prepares = 0;
	const individual = [
		await filterAppConnectionResourceTools(db, app, tools),
		await filterAppConnectionResourceTools(db, secondApp!, secondTools),
	];
	const individualPrepares = prepares;
	prepares = 0;
	const batched = await filterAppConnectionResourceToolsForApps(db, [
		{ app, tools },
		{ app: secondApp!, tools: secondTools },
	]);
	expect(batched).toEqual(individual);
	expect(prepares).toBe(1);
	expect(prepares).toBeLessThan(individualPrepares);
});

it("resolves shared source tools through the aggregate ownership rule and refuses another tenant", async () => {
	const { db, app } = await fixture();
	await db
		.insert(organizations)
		.values({ id: "platform", name: "Platform", slug: "tedix" });
	await db.update(apps).set({ organizationId: "platform" });
	await db.insert(policyPacks).values({
		id: "trust",
		name: "Trust",
		slug: "installation-trust",
		scope: "system",
		organizationId: null,
		target: "shared",
		status: "active",
		version: 1,
		publishedAt: "2026-01-01T00:00:00.000Z",
		publishedBy: "operator",
		definition: {
			installationTrust: {
				version: 1,
				aggregate: {
					sharedSourceOrganizationIds: ["platform"],
					aggregateHostOrganizationIds: [],
				},
			},
		},
	});

	expect(
		(
			await getAggregateConnectionSourceTool(db, {
				organizationId: "org-a",
				appId: app.id,
				toolId: "issue_write",
			})
		)?.toolId,
	).toBe("issue_write");
	await db.update(apps).set({ organizationId: "org-b" });
	expect(
		await getAggregateConnectionSourceTool(db, {
			organizationId: "org-a",
			appId: app.id,
			toolId: "issue_write",
		}),
	).toBeUndefined();
});
