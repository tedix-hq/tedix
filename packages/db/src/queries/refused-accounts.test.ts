import { expect, it, onTestFinished } from "vite-plus/test";
import { signInIdentities } from "../test/sign-in-identity";
import { createMigratedPostgres } from "../test/test-postgres";
import { readAccountMarks } from "./connection-account-marks";
import { updatePersonalConnections } from "./personal-connection-records";
import { ACCOUNT_REFUSED_SCHEMA, noteAccountAnswer } from "./refused-accounts";
import { updateSharedConnections } from "./shared-connection-records";

it("tells the organization owner once until the account works again", async () => {
	const { db, close, engine } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('org','Willowbrook','willowbrook');
		INSERT INTO users(id,email) VALUES('u-owner','owner@example.com');
		INSERT INTO organization_members(id,organization_id,user_id,email,role,status) VALUES('m1','org','u-owner','owner@example.com','owner','active');
		${signInIdentities({ "u-owner": "d-owner" })}
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES('p','org','P','Project','2026-01-01T00:00:00.000Z');
	`);
	const shared = {
		organizationId: "org",
		providerId: "search",
		scope: "tenant",
	} as const;
	const answer = (accepted: boolean, minute: string) =>
		noteAccountAnswer(db, shared, accepted, `2026-12-01T10:${minute}:00.000Z`);
	const notices = async () =>
		(
			await engine.query<{ target_id: string; status: string }>(
				"SELECT target_id, status FROM work_interactions WHERE metadata->>'schema' = $1 ORDER BY created_at",
				[ACCOUNT_REFUSED_SCHEMA],
			)
		).rows;
	const refused = () =>
		readAccountMarks(db, "refused", { organizationId: "org" });

	await answer(true, "00");
	expect((await refused()).size).toBe(0);
	// Calls that fail together are one refusal.
	await Promise.all([answer(false, "01"), answer(false, "01")]);
	await answer(false, "01");
	expect([...(await refused()).keys()]).toEqual(["search"]);
	expect(await notices()).toEqual([]);
	await Promise.all([answer(false, "05"), answer(false, "05")]);
	await answer(false, "09");
	expect(await notices()).toEqual([{ target_id: "u-owner", status: "open" }]);

	await answer(true, "10");
	expect((await refused()).size).toBe(0);
	expect((await notices()).map(({ status }) => status)).toEqual(["cancelled"]);

	await answer(false, "20");
	await answer(false, "25");
	await updateSharedConnections(db, "org", { connected: ["search"] });
	expect((await refused()).size).toBe(0);
	expect((await notices()).map(({ status }) => status)).toEqual([
		"cancelled",
		"cancelled",
	]);

	// A personal account is its owner's business: marked, never announced.
	const personal = { ...shared, scope: "user", userId: "d-owner" } as const;
	for (const minute of ["30", "35"])
		await noteAccountAnswer(
			db,
			personal,
			false,
			`2026-12-01T10:${minute}:00.000Z`,
		);
	const own = () => readAccountMarks(db, "refused", { userId: "d-owner" });
	expect([...(await own()).keys()]).toEqual(["search"]);
	expect(await notices()).toHaveLength(2);
	await updatePersonalConnections(db, "d-owner", { connected: ["search"] });
	expect((await own()).size).toBe(0);
});
