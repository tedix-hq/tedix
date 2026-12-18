import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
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
					throw new Error("D1 write failed");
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

function seed() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('org','Willowbrook','willowbrook');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status,kind) VALUES
			('m1','org','d-owner','u-owner','owner@example.com','owner','active','human'),
			('m2','org','d-admin','u-admin','admin@example.com','admin','active','human'),
			('m3','org','d-pat','u-pat','pat@example.com','member','active','human');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES('p-old','org','OLD','Oldest','2026-01-01T00:00:00.000Z');
		INSERT INTO billing_credit_notices(organization_id,period_start,threshold,reached_at)
			VALUES('org','2026-11-01T00:00:00.000Z',80,'2026-11-19T11:00:00.000Z');
	`);
	sqlite
		.prepare(
			`INSERT INTO billing_plan_versions (
				id, plan_key, version, status, name, currency, monthly_price_micros,
				annual_price_micros, max_tedis, max_cron_jobs_per_tedi,
				max_iterations_per_task, allow_overage, included_monthly_credits,
				credit_fx, metadata, effective_at, created_at
			) VALUES ('test-plan','growth',99,'active','Growth','eur',
				200000000,2000000000,1,10,16,1,100,?,'{}','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`,
		)
		.run(FX);
	sqlite.exec(`
		INSERT INTO billing_accounts (
			organization_id, plan_version_id, status, billing_mode, overage_enabled,
			period_start, period_end, created_at, updated_at
		) VALUES ('org','test-plan','active','stripe',0,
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
		sqlite,
		db: createDbClient(createD1Facade(sqlite)),
		env: {
			EMAIL,
			OS_URL: "https://os.example.test",
			SHARE_EMAIL_FROM: "billing@example.test",
		},
		sent,
		cards: () =>
			sqlite
				.prepare(
					"SELECT target_id FROM work_interactions WHERE json_extract(metadata,'$.schema')='tedix.credit-notice.v1' ORDER BY target_id",
				)
				.all() as Array<{ target_id: string }>,
	};
}

describe("credit notice delivery", () => {
	it("tells each admin once by Deck card and email, never the members", async () => {
		const { db, env, sent, cards } = seed();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(await deliverCreditNotices(env, db, NOW)).toMatchObject({
				planned: 1,
				queued: 4,
				claimed: 4,
				sent: 4,
				failed: 0,
			});
			expect(cards().map((row) => row.target_id)).toEqual([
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
			expect(cards()).toHaveLength(2);
		} finally {
			warn.mockRestore();
		}
	});

	it("does not schedule a resend when only the sent mark fails", async () => {
		const { sqlite, db, env, sent } = seed();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		markSent.failNext = true;
		try {
			expect(await deliverCreditNotices(env, db, NOW)).toMatchObject({
				claimed: 4,
				sent: 4,
				failed: 0,
			});
			expect(sent).toHaveLength(2);
			const rows = sqlite
				.prepare(
					"SELECT status, attempt_count FROM billing_credit_notice_deliveries ORDER BY status",
				)
				.all();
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
