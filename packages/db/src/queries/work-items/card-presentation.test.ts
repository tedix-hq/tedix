import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	saveDecisionCardPresentation,
	listDecisionCardPresentations,
} from "./card-presentation";
import { respondToWorkInteraction } from "./interaction-responses";
import { cancelWorkInteraction } from "./interaction-transitions";

const oldCopy = {
	version: 1 as const,
	title: "Review the account test",
	body: "The account test needs approval.",
	recommendation: "Review because permission is pending.",
};
const copy = {
	version: 2 as const,
	title: "Allow a test account?",
	body: "Checks the profile page in a separate browser.",
	recommendation: "The owner needs proof that sign-in works.",
};
async function fixture(expiresAt?: string) {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'), ('other','Other','other');
		INSERT INTO users(id,email) VALUES ('author','author@example.test'), ('robin','robin@example.test');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES
			('m-author','org','author','author','author@example.test','member','active'),
			('m-robin','org','robin','robin','robin@example.test','member','active');
		INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision)
		VALUES ('work','org','Work','2026-01-01T00:00:00.000Z','test');
	`);
	await engine.query(
		`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata,expires_at)
		VALUES ('card','org','work','question','Original title','Original prompt','user','author','user','robin','2026-01-01T00:00:00.000Z',$1,$2)`,
		[{ cardPresentation: oldCopy }, expiresAt ?? null],
	);
	const readPresentation = async () =>
		(
			await engine.query<{
				presentation: typeof copy & { copyHistory: unknown[] };
			}>("SELECT presentation FROM work_interaction_card_presentations")
		).rows[0]?.presentation;
	return { db, engine, readPresentation };
}
const input = {
	orgId: "org",
	requestId: "card",
	personId: "robin",
	expectedVersion: 1,
	presentation: copy,
};
it("retains all previous texts atomically while returning only current display copy", async () => {
	const { db, engine, readPresentation } = await fixture();
	expect((await saveDecisionCardPresentation(db, input))?.presentation).toEqual(
		copy,
	);
	const second = { ...copy, title: "Allow the profile test?" };
	await saveDecisionCardPresentation(db, { ...input, presentation: second });
	expect(await readPresentation()).toMatchObject({
		copyHistory: [oldCopy, copy],
		title: second.title,
	});
	const listed = await listDecisionCardPresentations(db, {
		orgId: "org",
		personId: "robin",
		requests: [
			{ id: "card", version: 1, targetType: "user", targetId: "robin" },
		],
	});
	expect(listed[0]?.presentation).toEqual(second);
	expect(
		(
			await engine.query(
				"SELECT subject,prompt,status,version FROM work_interactions",
			)
		).rows,
	).toEqual([
		{
			subject: "Original title",
			prompt: "Original prompt",
			status: "open",
			version: 1,
		},
	]);
});
it.each([
	{ orgId: "other" },
	{ personId: "other" },
	{ expectedVersion: 2 },
	{ status: "resolved" },
	{ status: "cancelled" },
	{ expiresAt: "2026-01-03T00:00:00.000Z" },
] as const)(
	"rejects a changed, decided, expired or foreign card without touching history: %j",
	async (change) => {
		const { db, readPresentation } = await fixture(
			"expiresAt" in change ? change.expiresAt : undefined,
		);
		vi.useFakeTimers({ toFake: ["Date"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
		expect(await saveDecisionCardPresentation(db, input)).not.toBeNull();
		const before = await readPresentation();
		const transition = {
			orgId: input.orgId,
			interactionId: input.requestId,
			expectedVersion: input.expectedVersion,
			now: new Date().toISOString(),
		};
		if ("status" in change) {
			if (change.status === "resolved") {
				await respondToWorkInteraction(db, {
					...transition,
					id: "answer",
					responder: { type: "user", id: "robin" },
					responseKind: "answer",
					body: "Reviewed",
					resolvesRequest: true,
				});
			} else {
				await cancelWorkInteraction(db, {
					...transition,
					actor: { type: "user", id: "robin" },
				});
			}
		}
		if ("expiresAt" in change)
			vi.setSystemTime(new Date("2026-01-04T00:00:00.000Z"));
		expect(
			await saveDecisionCardPresentation(db, {
				...input,
				...("status" in change ? { expectedVersion: 2 } : change),
			}),
		).toBeNull();
		expect(await readPresentation()).toEqual(before);
	},
);
it("does not expose another recipient's history or stale-version copy", async () => {
	const { db } = await fixture();
	await saveDecisionCardPresentation(db, input);
	for (const [personId, version] of [
		["other", 1],
		["robin", 2],
	] as const)
		expect(
			await listDecisionCardPresentations(db, {
				orgId: "org",
				personId,
				requests: [
					{ id: "card", version, targetType: "user", targetId: personId },
				],
			}),
		).toEqual([]);
});
