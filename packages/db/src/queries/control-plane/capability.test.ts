import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { policyPacks } from "../../schema/control-plane";
import { organizations } from "../../schema/organizations";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import { createPolicyPack } from "./definitions";
import { publishPolicyPackRevision } from "./revisions";
import { resolveCapability } from "./capability";

const ROUTES_V1 = {
	modelRoutes: {
		version: 1,
		routes: [
			{
				id: "litellm",
				api: "openai-chat",
				baseUrl: "https://gateway.example.com/v1",
				auth: {
					kind: "bearer",
					header: "authorization",
					credentialRef: "ORG_LLM_KEY",
				},
				models: { "azure/chat": "litellm-chat" },
			},
		],
		defaultRouteId: "litellm",
		backup: [],
		platformFallback: false,
	},
};

function setup(): DbClient {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = ON;");
	sqlite.exec(schemaDdl(organizations, policyPacks));
	sqlite.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-1', 'Org One', 'org-one'),
			('org-2', 'Org Two', 'org-two');
	`);
	return createDbClient(createD1Facade(sqlite));
}

async function publish(db: DbClient, packId: string, definition: unknown) {
	return publishPolicyPackRevision(db, {
		revisionId: packId,
		definition: definition as never,
		publishedBy: "test",
	});
}

describe("resolveCapability — organization model routes", () => {
	it("returns the platform owner and null definition when nothing is published", async () => {
		const db = setup();
		expect(await resolveCapability(db, "org-1", "model-route")).toBeNull();
	});

	it("a run keeps its pinned revision when the organization override changes", async () => {
		const db = setup();
		const pack = await createPolicyPack(db, {
			name: "Model routes",
			slug: "model-routes",
			description: null,
			scope: "organization",
			status: "active",
			target: "shared",
			definition: ROUTES_V1,
			organizationId: "org-1",
			publishedBy: "test",
			changeSummary: "Initial revision",
		});
		const resolved = await resolveCapability(db, "org-1", "model-route");
		expect(resolved?.owner).toBe("organization");
		expect(resolved?.revisionId).toBe(pack.id);
		expect(resolved?.version).toBe(1);

		// The organization publishes a new override — the run's pin holds.
		const next = await publish(db, pack.id, {
			modelRoutes: { ...ROUTES_V1.modelRoutes, platformFallback: true },
		});
		expect(next.ok).toBe(true);
		if (!next.ok) throw new Error("publish failed");
		expect(next.revision.version).toBe(2);

		const head = await resolveCapability(db, "org-1", "model-route");
		expect(head?.revisionId).toBe(next.revision.id);
		expect(head?.version).toBe(2);

		const pinned = await resolveCapability(db, "org-1", "model-route", pack.id);
		expect(pinned?.revisionId).toBe(pack.id);
		expect(pinned?.version).toBe(1);
		expect(pinned?.owner).toBe("organization");
		expect(pinned?.definition).toEqual(ROUTES_V1);
	});

	it("another organization cannot resolve the route or pin its revision", async () => {
		const db = setup();
		const pack = await createPolicyPack(db, {
			name: "Model routes",
			slug: "model-routes",
			description: null,
			scope: "organization",
			status: "active",
			target: "shared",
			definition: ROUTES_V1,
			organizationId: "org-1",
			publishedBy: "test",
			changeSummary: "Initial revision",
		});
		// Org 2 never sees org 1's head.
		expect(await resolveCapability(db, "org-2", "model-route")).toBeNull();
		// Nor can it pin org 1's revision id directly.
		expect(
			await resolveCapability(db, "org-2", "model-route", pack.id),
		).toBeNull();
	});

	it("falls back to the published system route when the organization has no override", async () => {
		const db = setup();
		await createPolicyPack(db, {
			name: "Platform model routes",
			slug: "model-routes",
			description: null,
			scope: "system",
			status: "active",
			target: "shared",
			definition: ROUTES_V1,
			organizationId: null,
			publishedBy: "test",
			changeSummary: "Initial revision",
		});
		const resolved = await resolveCapability(db, "org-1", "model-route");
		expect(resolved?.owner).toBe("platform");
		expect(resolved?.definition).toEqual(ROUTES_V1);
	});

	it("an archived pin still answers — a run keeps its recorded revision", async () => {
		const db = setup();
		const pack = await createPolicyPack(db, {
			name: "Model routes",
			slug: "model-routes",
			description: null,
			scope: "organization",
			status: "active",
			target: "shared",
			definition: ROUTES_V1,
			organizationId: "org-1",
			publishedBy: "test",
			changeSummary: "Initial revision",
		});
		await publishPolicyPackRevision(db, {
			revisionId: pack.id,
			status: "archived",
			changeSummary: "Archived definition",
			publishedBy: "test",
		});
		expect(await resolveCapability(db, "org-1", "model-route")).toBeNull();
		const pinned = await resolveCapability(db, "org-1", "model-route", pack.id);
		expect(pinned?.revisionId).toBe(pack.id);
	});
});
