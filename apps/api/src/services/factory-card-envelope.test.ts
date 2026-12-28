import {
	osGadgetRevisions,
	osGadgets,
} from "@tedix/db/schema-pg/tables/os-apps";
import { osWorkspaces } from "@tedix/db/schema-pg/tables/workspaces";
import { CreateWorkItemInputSchema } from "@tedix/api-contract/schemas/work-item-input";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import type { BaseContext } from "../rpc/orpc";

const outputs = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@orpc/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@orpc/server")>()),
	call: (_procedure: unknown, input: { outputId: string }) =>
		outputs.get(input),
}));
vi.mock("../rpc/routers/os-workspaces", () => ({
	osWorkspacesContractRouter: { outputs: { get: "outputs.get" } },
}));

import { prepareFactoryCard } from "./factory-card-envelope";

const ORG = "org-cards";
const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const SHEET = "22222222-2222-4222-8222-222222222222";

const source = {
	label: "Forum",
	workspaceId: WORKSPACE,
	cardSheetPrefix: "Forum cards ",
	columns: {
		type: "Type",
		source: "Thread",
		why: "Why",
		action: "Action",
		useful: "Useful?",
		reason: "Reason",
		done: "Done?",
		score: "Score",
		timing: "Timing",
	},
	doIt: "approve",
	protectedEffects: ["message"],
	scoring: { weights: { fresh_thread: 0.5 }, maxAgeDays: 3 },
};

async function context() {
	const { db } = await migratedCoreFixture();
	await seedCoreOrganizations(db, ORG);
	await db.insert(osWorkspaces).values({
		id: WORKSPACE,
		organizationId: ORG,
		name: "Card workspace",
		createdByKind: "user",
		createdById: "owner",
	});
	await db.insert(osGadgets).values({
		id: "gadget-review",
		organizationId: ORG,
		workspaceId: WORKSPACE,
		name: "Card review",
		currentRevisionId: "rev-1",
		createdByKind: "user",
		createdById: "owner",
	});
	await db.insert(osGadgetRevisions).values({
		id: "rev-1",
		organizationId: ORG,
		gadgetId: "gadget-review",
		revision: 1,
		manifest: JSON.stringify({
			entry: "tedix:app/card-review",
			capabilities: [],
			config: { version: 1, sources: [source] },
		}),
		createdByKind: "user",
		createdById: "owner",
	});
	return { db } as unknown as BaseContext;
}

function work(patch: Record<string, unknown> = {}) {
	return CreateWorkItemInputSchema.parse({
		title: "Reply to the thread about trail shoes",
		factoryCard: { cardSheetId: SHEET, row: 0 },
		metadata: { origin: "card-review" },
		...patch,
	});
}

beforeEach(() => {
	outputs.get.mockReset().mockResolvedValue({
		output: {
			id: SHEET,
			workspaceId: WORKSPACE,
			title: "Forum cards 2026-10-26",
			createdAt: "2026-10-26T06:00:00.000Z",
		},
		currentRevision: {
			revision: 3,
			content: {
				kind: "sheet",
				columns: [
					"Type",
					"Thread",
					"Why",
					"Action",
					"Useful?",
					"Reason",
					"Done?",
					"Score",
					"Timing",
				],
				rows: [
					[
						"Reply",
						"Trail shoes https://forum.example/t/42",
						"A runner asks which shoe fits wide feet",
						"Draft a reply",
						"",
						"",
						"",
						"0.82",
						"Today",
					],
				],
			},
		},
	});
});

describe("prepareFactoryCard", () => {
	it("refuses a caller-written envelope next to a factory card", async () => {
		await expect(
			prepareFactoryCard(
				await context(),
				ORG,
				work({ metadata: { decisionDeck: { kind: "proposal" } } }),
			),
		).rejects.toThrow(/server-derived/);
	});

	it("rejects a row that is not a card and a sheet no source reads", async () => {
		await expect(
			prepareFactoryCard(
				await context(),
				ORG,
				work({ factoryCard: { cardSheetId: SHEET, row: 5 } }),
			),
		).rejects.toThrow(/not a card/);
		outputs.get.mockResolvedValueOnce({
			output: {
				id: SHEET,
				workspaceId: WORKSPACE,
				title: "Inbox cards 2026-10-26",
				createdAt: "2026-10-26T06:00:00.000Z",
			},
			currentRevision: {
				revision: 1,
				content: { kind: "sheet", columns: [], rows: [] },
			},
		});
		await expect(
			prepareFactoryCard(await context(), ORG, work()),
		).rejects.toThrow(/No Card review or Decisions source/);
	});
});
