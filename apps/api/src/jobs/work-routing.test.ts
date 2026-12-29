import { describe, expect, it, vi } from "vite-plus/test";
import { getWorkItemCommentById } from "@tedix/db/queries/work-items/comments";
import { workRoutingCommentId } from "@tedix/db/queries/work-items/work-routing";
import { acceptWorkItem } from "@tedix/db/queries/work-items/work-item-accept";
import { migratedCoreFixture } from "../../test/core-postgres";
import { routeOrganizationWork } from "./work-routing";

const T0 = "2026-10-26T08:00:00.000Z";
const NOW = "2026-10-27T08:00:00.000Z";
const WREN = "00000000-0000-4000-8000-0000000000c1";
const policy = {
	enabled: true,
	workKindStewards: { research: WREN },
	autoRoute: { enabled: true, maxPerRun: 1 },
};

async function fixture() {
	const { db, engine } = await migratedCoreFixture();
	await engine.exec(`
		INSERT INTO organizations(id,name,slug,metadata) VALUES('orchard','Orchard','orchard','${JSON.stringify({ workStewardship: policy })}');
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('${WREN}','orchard','Wren','wren','active');
	`);
	const contract = JSON.stringify({ version: 1, doneLooksLike: "A memo" });
	await engine.query(
		`INSERT INTO work_items(id,org_id,title,description,disposition,work_kind,acceptance_contract,created_at,admission_spec_revision) VALUES
		 ('pay','orchard','Pay the supplier invoice','Transfer the payment to the supplier today.','accepted','research',$1,$2,'revision-1'),
		 ('memo','orchard','Summarize competitor pricing pages','Read the public pages and write a memo.','accepted','research',$1,'2026-10-26T08:01:00.000Z','revision-1'),
		 ('memo2','orchard','Summarize partner newsletters',NULL,'accepted','research',$1,'2026-10-26T08:02:00.000Z','revision-1')`,
		[contract, T0],
	);
	// Acceptance itself must leave the task to its steward.
	await engine.exec(
		"UPDATE work_items SET disposition='proposed', accountable_owner_type='user', accountable_owner_id='owner' WHERE id='memo'",
	);
	const accepted = await acceptWorkItem(db, {
		orgId: "orchard",
		workItemId: "memo",
		actor: { type: "user", id: "owner" },
		acceptanceContract: { version: 1, doneLooksLike: "A memo" },
		allowMissingProject: true,
	});
	expect(accepted).toMatchObject({ executorId: null, stewardId: WREN });
	const send = vi.fn(async (_request: Request) =>
		Response.json({ accepted: true, run_id: "run-memo" }),
	);
	const route = () =>
		routeOrganizationWork(db, {
			orgId: "orchard",
			policy,
			now: NOW,
			env: { ENVIRONMENT: "production" },
			send,
		});
	return { db, send, route };
}

describe("work routing", () => {
	it("delegates waiting Work to its steward once and records the run", async () => {
		const { db, send, route } = await fixture();

		expect(await route()).toEqual({ delegated: 1, reserved: 1 });
		expect(send).toHaveBeenCalledTimes(1);
		expect(send.mock.calls[0]![0].headers.get("X-Tedix-Host")).toBe(
			"wren.tedi.tedix.dev",
		);
		const skipped = await getWorkItemCommentById(
			db,
			workRoutingCommentId("pay"),
		);
		expect(skipped?.metadata).toMatchObject({
			outcome: "skipped",
			reservedClasses: expect.arrayContaining(["money"]),
		});

		// The per-run cap held memo2 back; the next run takes it, and nothing repeats.
		expect(await route()).toEqual({ delegated: 1, reserved: 0 });
		expect(await route()).toEqual({ delegated: 0, reserved: 0 });
		expect(send).toHaveBeenCalledTimes(2);
	});
});
