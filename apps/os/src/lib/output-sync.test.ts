import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import {
	applyOutputPatch,
	diffOutputContent,
	type OutputPatch,
} from "@tedix/api-contract/utils/output-patch";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { projectSheet } from "@tedix/api-contract/utils/output-merge";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	createOutputSync,
	type OutputSyncBridge,
	type SyncedOutput,
} from "./output-sync";

type Sheet = Extract<OsOutputContent, { kind: "sheet" }>;
type Saved = SyncedOutput<Sheet> & { output: { id: string; title: string } };

const sheet = (...values: (string | null)[]): Sheet =>
	canonicalizeOutputContent({
		kind: "sheet",
		columns: ["A"],
		rows: values.map((value) => [value]),
	}) as Sheet;

function server(first: Sheet) {
	const revisions = new Map<number, Sheet>([[1, first]]);
	let current = 1;
	const output = { id: "file", title: "Budget" };
	const full = (revision = current): Saved => ({
		output,
		revision: { revision, content: revisions.get(revision)! },
	});
	const call = vi.fn(async (method: string, args?: unknown) => {
		const input = args as {
			baseRevision: number;
			sinceRevision: number;
			revision: number;
			patch: OutputPatch;
		};
		if (method === "outputs.patch") {
			const sent = applyOutputPatch(
				revisions.get(input.baseRevision)!,
				input.patch,
			);
			// The server may store more than was sent; here, a trailing mark.
			const stored: Sheet =
				sent.rows.length > 2
					? (() => {
							const workbook = structuredClone(sent.workbook);
							workbook.sheets[0]!.rows.push([
								{ input: "stored", value: "stored" },
							]);
							return { ...sent, workbook, ...projectSheet(workbook) };
						})()
					: sent;
			revisions.set(++current, stored);
			return {
				output,
				revision: { revision: current },
				mergedWith: null,
				catchUp: diffOutputContent(sent, stored),
			};
		}
		if (method === "outputs.changes") {
			const since = revisions.get(input.sinceRevision);
			return {
				output,
				revision: { revision: current },
				patch: since ? diffOutputContent(since, revisions.get(current)!) : null,
				...(since ? {} : { content: revisions.get(current)! }),
			};
		}
		if (method === "outputs.readRevision") return full(input.revision);
		throw new Error(`unexpected ${method}`);
	});
	return {
		call,
		bridge: { call } as unknown as OutputSyncBridge,
		full,
		readFull: vi.fn(async () => full()),
		external(next: Sheet) {
			revisions.set(++current, next);
		},
		calls: (method: string) =>
			call.mock.calls.filter(([name]) => name === method),
	};
}

describe("editor file sync", () => {
	it("sends only what changed and holds what is stored afterwards", async () => {
		const host = server(sheet("a", "b"));
		const sync = createOutputSync<Sheet, Saved>(host.bridge, "slot");
		sync.remember(await host.readFull());
		const saved = await sync.save(sheet("a", "B"), 1, host.readFull);
		expect(host.calls("outputs.patch")).toEqual([
			[
				"outputs.patch",
				{
					slot: "slot",
					baseRevision: 1,
					patch: {
						kind: "sheet",
						ops: [
							{
								op: "set",
								path: [
									"workbook",
									"sheets",
									{ id: "sheet-1" },
									"rows",
									1,
									0,
									"input",
								],
								value: "B",
							},
							{
								op: "set",
								path: [
									"workbook",
									"sheets",
									{ id: "sheet-1" },
									"rows",
									1,
									0,
									"value",
								],
								value: "B",
							},
						],
					},
				},
			],
		]);
		expect(saved.revision).toEqual({ revision: 2, content: sheet("a", "B") });
		expect(saved.output).toEqual({ id: "file", title: "Budget" });
		await sync.save(sheet("a", "B", "c"), 2, host.readFull);
		expect(host.calls("outputs.patch")[1]![1]).toMatchObject({
			baseRevision: 2,
			patch: {
				ops: [
					{
						op: "splice",
						path: ["workbook", "sheets", { id: "sheet-1" }, "rows"],
					},
				],
			},
		});
		expect(host.readFull).toHaveBeenCalledTimes(1);
	});

	it("applies what the server stored beyond what was sent", async () => {
		const host = server(sheet("a", "b"));
		const sync = createOutputSync<Sheet, Saved>(host.bridge, "slot");
		sync.remember(await host.readFull());
		const saved = await sync.save(sheet("a", "b", "c"), 1, host.readFull);
		expect(saved.revision.content).toEqual(sheet("a", "b", "c", "stored"));
		expect(saved.revision.content).toEqual(host.full().revision.content);
	});

	it("catches up with someone else's save by fetching only the change", async () => {
		const host = server(sheet("a", "b"));
		const sync = createOutputSync<Sheet, Saved>(host.bridge, "slot");
		const first = sync.remember(await host.readFull());
		expect(await sync.latest(host.readFull)).toBe(first);
		host.external(sheet("a", "theirs"));
		const latest = await sync.latest(host.readFull);
		expect(latest.revision).toEqual({
			revision: 2,
			content: sheet("a", "theirs"),
		});
		expect(host.calls("outputs.changes").at(-1)![1]).toEqual({
			slot: "slot",
			sinceRevision: 1,
		});
		expect(host.readFull).toHaveBeenCalledTimes(1);
		expect(first.revision.content).toEqual(sheet("a", "b"));
	});

	it("compares unsaved changes from an earlier visit with the revision they were made from", async () => {
		const host = server(sheet("a", "b"));
		const sync = createOutputSync<Sheet, Saved>(host.bridge, "slot");
		host.external(sheet("a", "b", "theirs"));
		sync.remember(await host.readFull());
		await sync.save(sheet("mine", "b"), 1, host.readFull);
		expect(host.calls("outputs.readRevision")).toEqual([
			["outputs.readRevision", { slot: "slot", revision: 1 }],
		]);
		expect(host.calls("outputs.patch")[0]![1]).toEqual({
			slot: "slot",
			baseRevision: 1,
			patch: {
				kind: "sheet",
				ops: [
					{
						op: "set",
						path: [
							"workbook",
							"sheets",
							{ id: "sheet-1" },
							"rows",
							0,
							0,
							"input",
						],
						value: "mine",
					},
					{
						op: "set",
						path: [
							"workbook",
							"sheets",
							{ id: "sheet-1" },
							"rows",
							0,
							0,
							"value",
						],
						value: "mine",
					},
				],
			},
		});
	});

	it("resolves a save when the copy is forgotten while the patch is in flight", async () => {
		const host = server(sheet("a", "b"));
		let sync!: ReturnType<typeof createOutputSync<Sheet, Saved>>;
		const bridge = {
			call: async (method: string, args?: unknown) => {
				const answer = await host.call(method, args);
				if (method === "outputs.patch") sync.forget();
				return answer;
			},
		} as unknown as OutputSyncBridge;
		sync = createOutputSync<Sheet, Saved>(bridge, "slot");
		sync.remember(await host.readFull());
		const saved = await sync.save(sheet("a", "B"), 1, host.readFull);
		expect(saved.revision).toEqual({ revision: 2, content: sheet("a", "B") });
		expect(saved.output).toEqual({ id: "file", title: "Budget" });
	});
});
