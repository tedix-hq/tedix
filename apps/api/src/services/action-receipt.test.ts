import { describe, expect, it, vi } from "vite-plus/test";
import {
	actionReadbackPlan,
	verifyAction,
	renderActionReceipt,
} from "@tedix/api-contract/utils/action-receipt";

const input = {
	operation: "os.create_os_output",
	args: {},
	result: { output: { id: "output-1", status: "active" } },
	actor: "tedi:worker-1",
	origin: "https://os.example.test",
};

describe("verified action receipts", () => {
	it("reads the exact private draft without claiming member edit authority", async () => {
		const entry = {
			id: "skill-1",
			revision: 1,
			tediId: "builder-1",
			visibility: "private",
			lifecycleState: "draft",
			content: "Fictional workshop draft",
		};
		const write = {
			...input,
			operation: "skills.propose_workshop",
			endpoint: "skills/proposeWorkshop",
			result: { entry },
		};
		const receipt = await verifyAction({
			...write,
			read: async (tool, args, endpoint) => {
				expect(tool).toBe("get_skills");
				expect(args).toEqual({ id: "skill-1" });
				expect(endpoint).toBe("skills/get");
				return { entry };
			},
		});
		expect(receipt).toMatchObject({
			verified: true,
			url: "https://os.example.test/skills/skill-1",
			state: "draft, revision 1; member edit/reload unverified",
		});
		for (const changed of [
			null,
			{ ...entry, id: "other" },
			{ ...entry, revision: 2 },
			{ ...entry, tediId: "other" },
			{ ...entry, visibility: "organization" },
			{ ...entry, content: "stale" },
		]) {
			expect(
				(
					await verifyAction({
						...write,
						read: async () => ({ entry: changed }),
					})
				).verified,
			).toBe(false);
		}
		expect(
			(
				await verifyAction({
					...write,
					read: async () => {
						throw new Error("denied");
					},
				})
			).verified,
		).toBe(false);
	});
	it("reads after mutation and reports canonical state rather than the write response", async () => {
		const receipt = await verifyAction({
			...input,
			read: async (tool, args) => {
				expect(tool).toBe("get_os_output");
				expect(args).toEqual({ outputId: "output-1" });
				return {
					output: { id: "output-1", status: "archived" },
					currentRevision: { revision: 2 },
				};
			},
		});
		expect(receipt).toMatchObject({
			verified: true,
			state: "archived, revision 2",
			url: "https://os.example.test/outputs/output-1",
			actor: "tedi:worker-1",
		});
		expect(receipt.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(renderActionReceipt(receipt)).toContain("archived, revision 2");
	});
	it("acknowledges a native document commit without a second document fetch", async () => {
		const read = vi.fn(async () => ({
			output: { id: "output-1", status: "active" },
			currentRevision: { revision: 3 },
		}));
		const write = {
			...input,
			operation: "os.patch_os_document",
			endpoint: "osWorkspaces/outputs/patchDocument",
			args: { outputId: "output-1" },
			result: {
				output: {
					id: "output-1",
					kind: "document",
					currentRevisionId: "revision-2",
				},
				revision: { id: "revision-2", outputId: "output-1", revision: 2 },
			},
			read,
		};
		expect(
			await verifyAction({ ...write, useDocumentCommitReceipt: true }),
		).toMatchObject({
			verified: false,
			state: "saved revision 2; independent read-back not performed",
			url: "https://os.example.test/outputs/output-1",
		});
		expect(read).not.toHaveBeenCalled();

		expect(await verifyAction(write)).toMatchObject({
			verified: true,
			state: "active, revision 3",
		});
		expect(read).toHaveBeenCalledOnce();
	});
	it("reads a patched Output back unless the answer is its current revision", async () => {
		const read = vi.fn(async () => ({
			output: { id: "output-1", status: "active" },
			currentRevision: { revision: 3 },
		}));
		const patch = (currentRevisionId: string) => ({
			...input,
			operation: "os.patch_os_output",
			endpoint: "osWorkspaces/outputs/patch",
			useDocumentCommitReceipt: true,
			args: { outputId: "output-1" },
			result: {
				output: { id: "output-1", kind: "sheet", currentRevisionId },
				revision: { id: "revision-2", revision: 2, createdAt: "t" },
			},
			read,
		});
		expect(await verifyAction(patch("revision-2"))).toMatchObject({
			verified: false,
			state: "saved revision 2; independent read-back not performed",
		});
		expect(read).not.toHaveBeenCalled();
		expect(await verifyAction(patch("revision-3"))).toMatchObject({
			verified: true,
			state: "active, revision 3",
		});
		expect(read).toHaveBeenCalledOnce();
	});
	it.each([
		async () => {
			throw new Error("unavailable");
		},
		async () => ({ output: { id: "other", status: "active" } }),
		async () => ({ ok: false }),
	])("does not claim success when verification fails", async (read) => {
		const receipt = await verifyAction({ ...input, read });
		expect(receipt.verified).toBe(false);
		expect(renderActionReceipt(receipt)).toContain("verification unavailable");
	});
	it("does not guess a third-party read tool or treat an action acceptance as completion", async () => {
		let reads = 0;
		const receipt = await verifyAction({
			...input,
			operation: "supplier.send_invoice",
			read: async () => {
				reads++;
			},
		});
		expect(reads).toBe(0);
		expect(receipt.verified).toBe(false);
	});
	it("plans a Work Item read for Work Item writes only", () => {
		expect(
			actionReadbackPlan(
				"work.add_work_item_comment",
				{ id: "work-1" },
				{ id: "comment-1" },
				"workItems/addComment",
			),
		).toMatchObject({
			readEndpoint: "workItems/getById",
			args: { id: "work-1" },
		});
		for (const [operation, endpoint] of [
			["work.create_work_case", "workItems/createCase"],
			["work.update_work_case", "workItems/updateCase"],
			["work.reopen_epic", "workItems/reopenCase"],
			["work.move_epic", "workItems/moveCase"],
			["work.put_work_resource_pool", "workItems/putResourcePool"],
			["work.put_work_budget_envelope", "workItems/putBudgetEnvelope"],
		] as const) {
			for (const ep of [endpoint, undefined]) {
				expect(
					actionReadbackPlan(operation, {}, { id: "case-1" }, ep),
				).toBeNull();
			}
		}
	});
});
