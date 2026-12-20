import type { WorkspaceOutputRuntime } from "@tedix/db/queries/durable-sqlite/output-rpc";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { enrichInputValidationError } from "../input-validation-error";
import { clients, homeWorkspaceId } from "./__tests__/os-workspaces-clients";

let c: Awaited<ReturnType<typeof clients>>;
let workspaceId: string;
beforeEach(async () => {
	c = await clients();
	workspaceId = await homeWorkspaceId(c.env);
});
afterEach(() => {
	vi.restoreAllMocks();
});

async function draftId() {
	const { output } = await c.org1.outputs.create({
		workspaceId,
		kind: "document",
		title: "Letter",
		content: "First draft",
	});
	return output.id;
}

async function currentRevision(outputId: string) {
	return (await c.org1.outputs.get({ outputId })).currentRevision;
}

const paragraph = (text: string) => ({
	type: "paragraph",
	content: [{ type: "text", text }],
});

describe("revise_os_output", () => {
	it("preserves the saved draft when an overlapping revision is stale", async () => {
		const outputId = await draftId();
		const saved = await c.machine.outputs.revise({
			outputId,
			content: "Second draft",
			expectedRevision: 1,
		});
		expect(saved.status).toBe("saved");
		await expect(
			c.machine.outputs.revise({
				outputId,
				content: "Third draft",
				expectedRevision: 1,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await currentRevision(outputId)).toMatchObject({
			id: saved.revision.id,
			revision: 2,
			content: { blocks: [{ type: "paragraph", text: "Second draft" }] },
		});
	});

	it("reports the caller's stale revision ID and the current revision", async () => {
		const outputId = await draftId();
		const save = (version: number) =>
			c.machine.outputs.revise({ outputId, content: `Draft ${version}` });
		await save(2);
		const { revision: stale } = await save(3);
		await save(4);
		const { revision: latest } = await save(5);

		const revise = (expectedRevisionId: string) =>
			c.machine.outputs.revise({
				outputId,
				content: "Stale draft",
				expectedRevisionId,
			});
		await expect(revise(stale.id)).rejects.toMatchObject({
			code: "CONFLICT",
			data: { expectedRevision: 3, currentRevision: 5 },
		});

		const other = await currentRevision(await draftId());
		for (const id of [crypto.randomUUID(), other.id]) {
			await expect(revise(id)).rejects.toMatchObject({
				code: "CONFLICT",
				data: { expectedRevision: null, currentRevision: 5 },
			});
		}
		expect((await currentRevision(outputId)).id).toBe(latest.id);
	});

	it("returns the normalized revision and leaves it current on an identical retry", async () => {
		const outputId = await draftId();
		const input = {
			outputId,
			content: {
				kind: "document" as const,
				blocks: [],
				richText: { type: "doc" as const, content: [paragraph("## Terms")] },
			},
		};
		const saved = await c.machine.outputs.revise(input);
		expect(saved).toMatchObject({
			status: "saved",
			output: { currentRevisionId: saved.revision.id },
			revision: {
				revision: 2,
				content: { blocks: [{ type: "heading", level: 2, text: "Terms" }] },
			},
		});
		expect(await c.machine.outputs.revise(input)).toMatchObject({
			status: "unchanged",
			revision: { id: saved.revision.id },
		});
		expect(await currentRevision(outputId)).toMatchObject({
			id: saved.revision.id,
			content: saved.revision.content,
		});
	});
});

describe("create_os_output with a richText body", () => {
	const create = (
		content: Parameters<typeof c.machine.outputs.create>[0]["content"],
	) =>
		c.machine.outputs.create({
			workspaceId,
			kind: "document",
			title: "Letter",
			content,
		});

	it.each([
		["omitted", {}],
		["stale", { blocks: [{ type: "paragraph" as const, text: "Old text" }] }],
	] as const)(
		"stores blocks from richText when supplied blocks are %s",
		async (_label, fields) => {
			const { output } = await create({
				kind: "document",
				...fields,
				richText: { type: "doc", content: [paragraph("Dear customer")] },
			});
			expect((await currentRevision(output.id)).content).toMatchObject({
				blocks: [{ type: "paragraph", text: "Dear customer" }],
				richText: { content: [paragraph("Dear customer")] },
			});
		},
	);

	it.each([
		["malformed document", "not a document"],
		[
			"unrepresentable table row",
			{
				type: "doc",
				content: [
					{ type: "table", content: [{ type: "tableRow", content: [] }] },
				],
			},
		],
	])(
		"names richText and creates no file for a %s",
		async (_label, richText) => {
			// Router clients skip the HTTP handler's validation-error enrichment.
			await expect(
				create({ kind: "document", richText: richText as never }).catch(
					(error) => {
						throw enrichInputValidationError(error);
					},
				),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: expect.stringContaining("content.richText"),
			});
			expect((await c.org1.outputs.list({ workspaceId })).items).toEqual([]);
		},
	);
});

describe("move_os_output refusals", () => {
	let move: { outputId: string; workspaceId: string };
	const runtime = () =>
		(c.env as unknown as { WORKSPACE_RUNTIME: WorkspaceOutputRuntime })
			.WORKSPACE_RUNTIME;

	beforeEach(async () => {
		const { workspace } = await c.org1.workspaces.create({ name: "Launch" });
		move = { outputId: await draftId(), workspaceId: workspace.id };
	});

	it("says the file is gone when the store no longer has it", async () => {
		vi.spyOn(runtime(), "transferOutput").mockResolvedValue({
			ok: false,
			reason: "not_found",
		});
		await expect(c.org1.outputs.move(move)).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: expect.stringMatching(/deleted or already moved/i),
		});
	});

	it("reports an interrupted move so the caller can recover", async () => {
		vi.spyOn(runtime(), "transferOutput").mockRejectedValue(
			new Error("Lost transfer reply"),
		);
		vi.spyOn(console, "error").mockImplementation(() => {});
		await expect(c.org1.outputs.move(move)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: expect.stringMatching(/read the file.*which workspace/i),
		});
	});
});
