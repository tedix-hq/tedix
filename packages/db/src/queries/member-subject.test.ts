import { readFileSync } from "node:fs";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { signInIdentities } from "../test/sign-in-identity";
import { createMigratedPostgres } from "../test/test-postgres";
import { getMemberAccessByUserId, getMemberByUserId } from "./member-reads";

const DROP = readFileSync(
	new URL(
		"../../drizzle-pg/20261228035855_drop-member-column-keep-copy/migration.sql",
		import.meta.url,
	),
	"utf8",
).replaceAll("--> statement-breakpoint", "");

async function fixture() {
	const pg = await createMigratedPostgres();
	onTestFinished(pg.close);
	await pg.engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org', 'Org', 'org');
		INSERT INTO users (id, email) VALUES ('ada', 'ada@example.test');
		INSERT INTO tedis (id, organization_id, name, slug, descope_user_id)
			VALUES ('tedi', 'org', 'Tedi', 'tedi', 'tedi-subject'), ('tedi-2', 'org', 'Two', 'two', 'tedi-subject-2');
		INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
			VALUES ('ada-seat', 'org', 'ada', 'ada@example.test', 'owner', 'active'),
				('invite', 'org', NULL, 'new@example.test', 'member', 'invited');
	`);
	return pg;
}

/** The schema and rows as they are before the drop. */
async function beforeDrop() {
	const pg = await fixture();
	await pg.engine.exec(`
		ALTER TABLE organization_members ADD COLUMN descope_user_id text;
		CREATE UNIQUE INDEX uniq_org_member ON organization_members (organization_id, descope_user_id);
		CREATE INDEX idx_org_members_user ON organization_members (descope_user_id);
		UPDATE organization_members SET descope_user_id = 'ada-subject' WHERE id = 'ada-seat';
		UPDATE organization_members SET descope_user_id = 'pending:invite' WHERE id = 'invite';
		INSERT INTO organization_members (id, organization_id, descope_user_id, email, role, status)
			VALUES ('tedi-seat', 'org', 'tedi-subject', 'tedi@example.test', 'admin', 'active');
	`);
	const statuses = async () =>
		(
			await pg.engine.query<{ id: string; status: string }>(
				"SELECT id, status FROM organization_members ORDER BY id",
			)
		).rows;
	return {
		...pg,
		statuses,
		drop: () => pg.engine.exec(`BEGIN; ${DROP}; COMMIT;`),
	};
}

describe("membership sign-in subject", () => {
	it("finds a member by any active sign-in identity and names them by the first", async () => {
		const { db, engine } = await fixture();
		await engine.exec(
			signInIdentities({ ada: "first" }) + signInIdentities({ ada: "second" }),
		);
		await engine.exec(
			"UPDATE principal_identities SET created_at = '2026-01-01' WHERE subject = 'first'",
		);
		// Without an identity the user id is the subject; with one it is not.
		expect(await getMemberByUserId(db, "org", "ada")).toBeUndefined();
		for (const subject of ["first", "second"])
			expect(await getMemberByUserId(db, "org", subject)).toMatchObject({
				id: "ada-seat",
				descopeUserId: "first",
			});
		await engine.exec(
			"UPDATE principal_identities SET status = 'revoked' WHERE subject = 'second'",
		);
		expect(await getMemberAccessByUserId(db, "org", "second")).toBeUndefined();
		expect(
			await getMemberAccessByUserId(db, "org", "pending:invite"),
		).toBeUndefined();
	});
});

describe("dropping the stored sign-in subject", () => {
	it("ends only the tedi's seat and keeps enough to rebuild the column", async () => {
		const { engine, statuses, drop } = await beforeDrop();
		await engine.exec(signInIdentities({ ada: "ada-subject" }));
		const members = async () =>
			(
				await engine.query(
					"SELECT to_jsonb(m) AS row FROM organization_members m ORDER BY id",
				)
			).rows;
		const before = await members();
		await drop();
		expect(await statuses()).toEqual([
			{ id: "ada-seat", status: "active" },
			{ id: "invite", status: "invited" },
			{ id: "tedi-seat", status: "deactivated" },
		]);
		const { rows: columns } = await engine.query(
			"SELECT 1 FROM information_schema.columns WHERE table_name = 'organization_members' AND column_name = 'descope_user_id'",
		);
		expect(columns).toEqual([]);

		// Every member can read audit events: the event carries no personal data.
		const { rows: events } = await engine.query(
			"SELECT actor_type, resource_id, metadata FROM audit_delivery_outbox WHERE action = 'member.seat_ended'",
		);
		expect(events).toEqual([
			{
				actor_type: "service",
				resource_id: "tedi-seat",
				metadata: {
					workItemId: expect.any(String),
					reason: expect.any(String),
				},
			},
		]);
		const { rows: copies } = await engine.query<{ copy: string }>(
			"SELECT cursor::text AS copy FROM platform_cron_checkpoints WHERE schedule_id = 'member-sign-in-column-copy'",
		);
		expect(copies).toHaveLength(1);
		expect(copies[0]!.copy).not.toContain("@example.test");

		await engine.exec(`
			ALTER TABLE organization_members ADD COLUMN descope_user_id text;
			UPDATE organization_members m
			SET descope_user_id = k.descope_user_id, status = k.status,
				updated_at = coalesce(seat.updated_at, m.updated_at)
			FROM platform_cron_checkpoints c
			CROSS JOIN LATERAL jsonb_to_recordset(c.cursor -> 'memberships')
				AS k(id text, descope_user_id text, status text)
			LEFT JOIN LATERAL jsonb_to_recordset(c.cursor -> 'endedSeats')
				AS seat(id text, updated_at text) ON seat.id = k.id
			WHERE c.schedule_id = 'member-sign-in-column-copy' AND m.id = k.id;
		`);
		expect(await members()).toEqual(before);
	});

	it.each([
		[
			"a second tedi seat",
			`${signInIdentities({ ada: "ada-subject" })}
			INSERT INTO organization_members (id, organization_id, descope_user_id, email, status)
				VALUES ('tedi-seat-2', 'org', 'tedi-subject-2', 'two@example.test', 'active')`,
			/found 2 such memberships/,
		],
		[
			"a member only the column can sign in",
			"SELECT 1",
			/1 active members have no matching sign-in identity/,
		],
		[
			"an incomplete copy",
			`${signInIdentities({ ada: "ada-subject" })}
			CREATE FUNCTION lose_one() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN NEW.cursor := NEW.cursor #- '{memberships,0}'; RETURN NEW; END $$;
			CREATE TRIGGER lose_one BEFORE INSERT ON platform_cron_checkpoints
				FOR EACH ROW EXECUTE FUNCTION lose_one()`,
			/the copy holds 2 of 3 values/,
		],
	])("changes nothing with %s", async (_case, seed, message) => {
		const { engine, statuses, drop } = await beforeDrop();
		await engine.exec(seed);
		const before = await statuses();
		await expect(drop()).rejects.toThrow(message);
		await engine.exec("ROLLBACK");
		expect(await statuses()).toEqual(before);
	});
});
