import { describe, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import { deliverCreditNotices } from "./credit-notice-delivery";

const markSent = vi.hoisted(() => ({ failNext: false }));
vi.mock(
	"@tedix/db/queries/billing/credit-notice-deliveries",
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import("@tedix/db/queries/billing/credit-notice-deliveries")
			>();
		return {
			...actual,
			markCreditNoticeDeliverySent: async (
				...args: Parameters<typeof actual.markCreditNoticeDeliverySent>
			) => {
				if (markSent.failNext) {
					markSent.failNext = false;
					throw new Error("Sent mark failed");
				}
				return actual.markCreditNoticeDeliverySent(...args);
			},
		};
	},
);

const NOW = Date.parse("2026-11-19T12:00:00.000Z");
const FX = JSON.stringify({
	microUsdPerEur: 1_000_000,
	source: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
	asOf: "2026-11-01",
});

async function seed() {
	const { db, engine } = await migratedCoreFixture();
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('org','Willowbrook','willowbrook');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status,kind) VALUES
			('m1','org','d-owner','u-owner','owner@example.com','owner','active','human'),
			('m2','org','d-admin','u-admin','admin@example.com','admin','active','human'),
			('m3','org','d-pat','u-pat','pat@example.com','member','active','human');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES('p-old','org','OLD','Oldest','2026-01-01T00:00:00.000Z');
		INSERT INTO billing_credit_notices(organization_id,period_start,threshold,reached_at)
			VALUES('org','2026-11-01T00:00:00.000Z',80,'2026-11-19T11:00:00.000Z');
	`);
	await engine.query(
		`INSERT INTO billing_plan_versions (
				id, plan_key, version, status, name, currency, monthly_price_micros,
				annual_price_micros, max_tedis, max_cron_jobs_per_tedi,
				max_iterations_per_task, allow_overage, included_monthly_credits,
				credit_fx, metadata, effective_at, created_at
			) VALUES ('test-plan','growth',99,'active','Growth','eur',
				200000000,2000000000,1,10,16,true,100,$1,'{}','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`,
		[FX],
	);
	await engine.exec(`
		INSERT INTO billing_accounts (
			organization_id, plan_version_id, status, billing_mode, overage_enabled,
			period_start, period_end, created_at, updated_at
		) VALUES ('org','test-plan','active','stripe',false,
			'2026-11-01T00:00:00.000Z','2026-12-01T00:00:00.000Z',
			'2026-11-01T00:00:00.000Z','2026-11-01T00:00:00.000Z');
	`);
	const sent: Array<{ to: unknown; subject: string; text: string }> = [];
	const EMAIL = {
		send: vi.fn(
			async (message: { to: string[]; subject: string; text: string }) => {
				sent.push({
					to: message.to,
					subject: message.subject,
					text: message.text,
				});
				return { messageId: `msg-${sent.length}` };
			},
		),
	} as unknown as SendEmail;
	return {
		engine,
		db,
		env: {
			EMAIL,
			OS_URL: "https://os.example.test",
			SHARE_EMAIL_FROM: "billing@example.test",
		},
		sent,
		cards: async () =>
			(
				await engine.query<{ target_id: string }>(
					"SELECT target_id FROM work_interactions WHERE metadata->>'schema'='tedix.credit-notice.v1' ORDER BY target_id",
				)
			).rows,
	};
}

describe("credit notice delivery", () => {
	it("tells each admin once by Deck card and email, never the members", async () => {
		const { db, env, sent, cards } = await seed();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(await deliverCreditNotices(env, db, NOW)).toMatchObject({
				planned: 1,
				queued: 4,
				claimed: 4,
				sent: 4,
				failed: 0,
			});
			expect((await cards()).map((row) => row.target_id)).toEqual([
				"u-admin",
				"u-owner",
			]);
			expect(sent.map((mail) => mail.to).sort()).toEqual([
				["admin@example.com"],
				["owner@example.com"],
			]);

			// Later ticks in the same period send nothing again.
			for (const later of [NOW + 15 * 60_000, NOW + 24 * 3_600_000])
				expect(await deliverCreditNotices(env, db, later)).toMatchObject({
					planned: 0,
					claimed: 0,
					sent: 0,
				});
			expect(sent).toHaveLength(2);
			expect(await cards()).toHaveLength(2);
		} finally {
			warn.mockRestore();
		}
	});

	it("on a plan without credits, sends the pay-as-you-go notice and nothing while that is off", async () => {
		const { engine, db, env, sent } = await seed();
		await engine.exec(
			"UPDATE billing_plan_versions SET included_monthly_credits=0 WHERE id='test-plan'",
		);
		await engine.exec(
			"UPDATE billing_accounts SET overage_enabled=true, hard_spend_limit_micros=1000000",
		);
		await deliverCreditNotices(env, db, NOW);
		const { rows } = await engine.query<{ card: string }>(
			"SELECT prompt || metadata::text AS card FROM work_interactions WHERE metadata->>'schema'='tedix.credit-notice.v1'",
		);
		const messages = [
			...sent.map((mail) => mail.subject + mail.text),
			...rows.map((row) => row.card),
		];
		expect(messages).toHaveLength(4);
		for (const message of messages) {
			expect(message).toContain(
				"80% of this month's pay-as-you-go limit of €1",
			);
			expect(message).toContain("Raise the limit or buy a credit pack");
			expect(message).not.toMatch(/turn on|month resets|renew/);
		}

		const off = await seed();
		await off.engine.exec(
			"UPDATE billing_plan_versions SET included_monthly_credits=0 WHERE id='test-plan'",
		);
		await deliverCreditNotices(off.env, off.db, NOW);
		expect(off.sent).toEqual([]);
		expect(await off.cards()).toEqual([]);
	});

	it("does not schedule a resend when only the sent mark fails", async () => {
		const { engine, db, env, sent } = await seed();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		markSent.failNext = true;
		try {
			expect(await deliverCreditNotices(env, db, NOW)).toMatchObject({
				claimed: 4,
				sent: 4,
				failed: 0,
			});
			expect(sent).toHaveLength(2);
			const { rows } = await engine.query(
				"SELECT status, attempt_count::int FROM billing_credit_notice_deliveries ORDER BY status",
			);
			expect(rows).toEqual([
				{ status: "sending", attempt_count: 0 },
				{ status: "sent", attempt_count: 0 },
				{ status: "sent", attempt_count: 0 },
				{ status: "sent", attempt_count: 0 },
			]);
		} finally {
			markSent.failNext = false;
			warn.mockRestore();
		}
	});
});
