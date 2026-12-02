import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { describe, expect, it } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { projectsContractRouter } from "./projects";

const ORG = "11111111-1111-4111-8111-111111111111";
const PRIVATE = "22222222-2222-4222-8222-222222222222";
const PUBLIC = "33333333-3333-4333-8333-333333333333";

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`
		INSERT INTO projects (id,org_id,key,name,created_at) VALUES
		('${PRIVATE}','${ORG}','A-PRIVATE','Private reviews','2026-01-01'),
		('${PUBLIC}','${ORG}','ORCHARD','Orchard research','2026-01-01');
		INSERT INTO organization_members (id,organization_id,descope_user_id,email,role,kind,status) VALUES
		('member','${ORG}','member','member@example.test','member','human','active'),
		('owner','${ORG}','owner','owner@example.test','owner','human','active');
		INSERT INTO work_items (id,org_id,title,project_id,created_at,admission_spec_revision) VALUES
		('private-item','${ORG}','Private review finding','${PRIVATE}','2026-01-01','test'),
		('public-item','${ORG}','Orchard research task','${PUBLIC}','2026-01-01','test');
	`);
	const facade = createD1Facade(sqlite);
	const db = createDbClient(facade);
	function client(role: "member" | "owner") {
		return createRouterClient(projectsContractRouter, {
			context: {
				authType: "user",
				user: { sub: role, roles: [role] },
				userRole: role,
				organizationId: ORG,
				db,
				env: {
					DB: facade,
					ENVIRONMENT: "test",
					AGENT_REVIEW_PROJECT_ID: PRIVATE,
				},
				headers: new Headers(),
				url: new URL("https://api.example.test/rpc/projects"),
			} as BaseContext,
		});
	}
	return { client };
}

describe("private review project visibility", () => {
	it("keeps the private project out of a member's list, count, and portfolio", async () => {
		const { client } = fixture();
		const member = client("member");
		const page = await member.list({ limit: 1 });
		expect(page.data.map((project) => project.id)).toEqual([PUBLIC]);
		expect(page.pagination).toMatchObject({ total: 1, hasMore: false });
		const result = await member.getPortfolio({});
		expect(result.data.map((row) => row.project.id)).toEqual([PUBLIC]);
		expect(result.data[0]).toMatchObject({
			total: 1,
			byDisposition: { proposed: 1 },
			next: { id: "public-item", title: "Orchard research task" },
		});
		expect(JSON.stringify(result)).not.toContain("Private review");
		await expect(member.get({ id: PRIVATE })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("retains the complete portfolio for an active organization owner", async () => {
		const { client } = fixture();
		const result = await client("owner").getPortfolio({});
		expect(result.data.map((row) => row.project.id)).toEqual([PRIVATE, PUBLIC]);
		expect(result.data.map((row) => row.total)).toEqual([1, 1]);
		expect((await client("owner").get({ id: PRIVATE })).id).toBe(PRIVATE);
	});
});
