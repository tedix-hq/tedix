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

const TOOL_GATEWAY_V1 = {
	toolGateway: {
		version: 1,
		endpoint: "https://tools.example.com/mcp",
		auth: {
			kind: "bearer",
			header: "authorization",
			credentialRef: "ORG_TOOL_KEY",
		},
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

describe("resolveCapability — organization tool gateway", () => {
	const newPack = (
		db: DbClient,
		over: { scope: "organization" | "system"; organizationId: string | null },
	) =>
		createPolicyPack(db, {
			name: "Tool gateway",
			slug: "tool-gateway",
			description: null,
			status: "active",
			target: "shared",
			definition: TOOL_GATEWAY_V1,
			publishedBy: "test",
			changeSummary: "Initial revision",
			...over,
		});

	it("a run keeps its pinned revision when the organization override changes", async () => {
		const db = setup();
		const pack = await newPack(db, {
			scope: "organization",
			organizationId: "org-1",
		});
		const resolved = await resolveCapability(db, "org-1", "tool-gateway");
		expect(resolved?.owner).toBe("organization");
		expect(resolved?.revisionId).toBe(pack.id);
		expect(resolved?.version).toBe(1);

		const next = await publish(db, pack.id, {
			toolGateway: {
				...TOOL_GATEWAY_V1.toolGateway,
				endpoint: "https://t2.example.com/mcp",
			},
		});
		expect(next.ok).toBe(true);
		if (!next.ok) throw new Error("publish failed");
		expect(next.revision.version).toBe(2);

		const head = await resolveCapability(db, "org-1", "tool-gateway");
		expect(head?.revisionId).toBe(next.revision.id);
		expect(head?.version).toBe(2);

		const pinned = await resolveCapability(
			db,
			"org-1",
			"tool-gateway",
			pack.id,
		);
		expect(pinned?.revisionId).toBe(pack.id);
		expect(pinned?.version).toBe(1);
		expect(pinned?.definition).toEqual(TOOL_GATEWAY_V1);
	});

	it("another organization cannot resolve the gateway or pin its revision", async () => {
		const db = setup();
		const pack = await newPack(db, {
			scope: "organization",
			organizationId: "org-1",
		});
		expect(await resolveCapability(db, "org-2", "tool-gateway")).toBeNull();
		expect(
			await resolveCapability(db, "org-2", "tool-gateway", pack.id),
		).toBeNull();
	});

	it("falls back to the published system gateway when the organization has no override", async () => {
		const db = setup();
		await newPack(db, { scope: "system", organizationId: null });
		const resolved = await resolveCapability(db, "org-1", "tool-gateway");
		expect(resolved?.owner).toBe("platform");
		expect(resolved?.definition).toEqual(TOOL_GATEWAY_V1);
	});

	it("an archived pin still answers — a run keeps its recorded revision", async () => {
		const db = setup();
		const pack = await newPack(db, {
			scope: "organization",
			organizationId: "org-1",
		});
		await publishPolicyPackRevision(db, {
			revisionId: pack.id,
			status: "archived",
			changeSummary: "Archived definition",
			publishedBy: "test",
		});
		expect(await resolveCapability(db, "org-1", "tool-gateway")).toBeNull();
		const pinned = await resolveCapability(
			db,
			"org-1",
			"tool-gateway",
			pack.id,
		);
		expect(pinned?.revisionId).toBe(pack.id);
	});
});
