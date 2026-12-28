import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { sql } from "drizzle-orm";
import { organizationMembers } from "@tedix/db/schema-pg/tables/access";
import { tedis } from "@tedix/db/schema-pg/tables/tedis";
import {
	osWorkspaces,
	workspaceActivity,
	workspaceFeedCursors,
	workspaceFeedLedger,
} from "@tedix/db/schema-pg/tables/workspaces";
import { coreDb, coreQueryDb, withCoreStore } from "@tedix/db/core-store/scope";
import { savePushConfig } from "@tedix/db/queries/web-push";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { pushWaitingWorkspaceApprovals } from "./workspace-approval-push";

vi.mock("@block65/webcrypto-web-push", () => ({
	buildPushPayload: vi.fn(async (message: { data: string }) => ({
		method: "POST",
		body: message.data,
	})),
}));

const WS = "00000000-0000-4000-8000-0000000000a1";
const CHAT = "chat-1";
const NOW = Date.parse("2026-11-12T09:00:00.000Z");
const sent: Array<{ endpoint: string; payload: Record<string, string> }> = [];
beforeEach(() => {
	sent.length = 0;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (endpoint: string, init: { body: string }) => {
			sent.push({ endpoint, payload: JSON.parse(init.body) });
			return new Response(null, { status: 201 });
		}),
	);
});
afterEach(() => {
	vi.unstubAllGlobals();
});

async function setup() {
	const { db, url } = await migratedCoreFixture();
	await seedCoreOrganizations(db, "org-a", "org-b");
	const at = new Date(NOW - 30_000).toISOString();
	await db.insert(osWorkspaces).values({
		id: WS,
		organizationId: "org-a",
		name: "Launch",
		createdByKind: "user",
		createdById: "ada",
		createdAt: at,
		updatedAt: at,
	} as typeof osWorkspaces.$inferInsert);
	// Cy only reads in this organization, so cannot decide a change.
	for (const name of ["ada", "ben", "cy"]) {
		await db.insert(organizationMembers).values({
			id: `member-${name}`,
			organizationId: "org-a",
			userId: name,
			email: `${name}@example.test`,
			name,
			role: name === "cy" ? "viewer" : "member",
			status: "active",
		} as typeof organizationMembers.$inferInsert);
		await db.run(sql.raw(signInIdentities({ [name]: `descope-${name}` })));
		await savePushConfig(
			db,
			{ organizationId: "org-a", userId: name },
			"subscription:device",
			{
				endpoint: `https://fcm.googleapis.com/${name}`,
				expirationTime: null,
				keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
			},
		);
	}
	let seq = 0;
	/** One feed row, as the workspace records it. */
	const record = async (
		operation: string,
		options: {
			by?: string;
			tedi?: string;
			turn?: string;
			description?: string;
		} = {},
	) => {
		seq += 1;
		const shared = {
			id: `${WS}:${seq}`,
			organizationId: "org-a",
			workspaceId: WS,
			seq,
			kind: "run" as const,
			entityId: options.turn ?? "turn-1",
			revision: 1,
			actorKind: options.tedi
				? ("tedi" as const)
				: options.by
					? ("user" as const)
					: ("service" as const),
			actorId:
				options.tedi ??
				(options.by ? `descope-${options.by}` : "workspace_object"),
			changeRecordId: `workspace-event:${seq}`,
		};
		await db.insert(workspaceFeedLedger).values({
			...shared,
			summary: JSON.stringify({
				conversationId: CHAT,
				...(options.description ? { description: options.description } : {}),
				action: {
					resource: "conversation",
					operation,
					outcome: "applied",
					surface: "workspace_object",
				},
			}),
			at,
		});
		await db
			.insert(workspaceActivity)
			.values({ ...shared, occurredAt: at, appliedAt: at });
		await db
			.insert(workspaceFeedCursors)
			.values({
				workspaceId: WS,
				organizationId: "org-a",
				lastSeq: seq,
				appliedAt: at,
				lastEventAt: at,
			})
			.onConflictDoUpdate({
				target: workspaceFeedCursors.workspaceId,
				set: { lastSeq: seq, appliedAt: at },
			});
	};
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		VAPID_PUBLIC_KEY: "public",
		VAPID_PRIVATE_KEY: "private",
		VAPID_SUBJECT: "mailto:push@example.test",
	} as unknown as CloudflareEnv;
	// The clients the workspace connections entrypoint passes in production.
	const sweep = (now = NOW) =>
		withCoreStore(env, () =>
			pushWaitingWorkspaceApprovals(
				{ db: coreDb(env), env },
				coreQueryDb(env),
				now,
				{ organizationId: "org-a", workspaceId: WS },
			),
		);
	const people = () =>
		sent.map((entry) => entry.endpoint.split("/").at(-1)).sort();
	return { db, record, sweep, people };
}

describe("workspace approval push", () => {
	it("notifies only owners who can decide and whose tedi belongs to the workspace organization", async () => {
		const { db, record, sweep, people } = await setup();
		for (const owner of ["ben", "cy", "ada"]) {
			await db.insert(tedis).values({
				runtimeProfileId: "fixture-runtime",
				id: `tedi-${owner}`,
				organizationId: owner === "ada" ? "org-b" : "org-a",
				name: "Helper",
				slug: `helper-${owner}`,
				ownerUserId: `descope-${owner}`,
			});
			await record("approval.requested", {
				tedi: `tedi-${owner}`,
				turn: owner,
			});
		}
		await sweep();
		expect(people()).toEqual(["ben"]);
	});

	it("notifies the workspace owner after 25 inactive feed actors", async () => {
		const { db, record, sweep, people } = await setup();
		await db.update(osWorkspaces).set({ ownerUserId: "descope-ada" });
		for (let index = 0; index < 25; index += 1) {
			const name = `past-actor-${index}`;
			await db.insert(organizationMembers).values({
				id: `member-${name}`,
				organizationId: "org-a",
				userId: name,
				email: `${name}@example.test`,
				name,
				role: "member",
				status: "deactivated",
			});
			await db.run(sql.raw(signInIdentities({ [name]: `descope-${name}` })));
			await record("turn.started", { by: name, turn: name });
		}
		await record("approval.requested");

		await sweep();
		expect(people()).toEqual(["ada"]);
	});

	it("tells people named by a later sign-in or by user id, in feed order", async () => {
		const { db, record, sweep } = await setup();
		await db.run(sql.raw(signInIdentities({ ben: "later-ben" })));
		// This user id is also Ben's second sign-in; the sign-in wins.
		await db.insert(organizationMembers).values({
			id: "a-member",
			organizationId: "org-a",
			userId: "later-ben",
			email: "other@example.test",
			role: "member",
			status: "active",
		});
		await db.run(sql.raw(signInIdentities({ "later-ben": "other" })));
		await db.update(osWorkspaces).set({ ownerUserId: "ada" });
		await db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
			id: "tedi-ben",
			organizationId: "org-a",
			name: "Helper",
			slug: "helper",
			ownerUserId: "later-ben",
		});
		await record("approval.requested", { tedi: "tedi-ben" });
		await sweep();
		expect(sent.map((entry) => entry.endpoint.split("/").at(-1))).toEqual([
			"ben",
			"ada",
		]);
	});

	it("sends the approval link once to eligible participants and skips viewers", async () => {
		const { record, sweep, people } = await setup();
		await record("turn.started", { by: "ben" });
		await record("turn.started", { by: "cy", turn: "turn-0" });
		await record("approval.requested", { description: "Creating a new app" });
		await sweep();
		expect(people()).toEqual(["ben"]);
		expect(sent[0]?.payload).toEqual({
			title: "Launch",
			body: expect.stringContaining("Creating a new app"),
			url: `/workspace/${WS}?conversation=${CHAT}&pane=chat`,
			conversationId: `workspace:${WS}`,
			tag: `approval:${WS}`,
		});
		await sweep(NOW + 120_000);
		expect(sent).toHaveLength(1);
	});
});
