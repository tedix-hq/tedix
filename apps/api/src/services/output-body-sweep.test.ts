import { expect, it } from "vite-plus/test";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import { getWorkspaceOutputIndexRevision } from "@tedix/db/queries/workspace-feed/read";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import { createWorkspaceTestCore } from "../../test/workspace-test-core";
import type { BaseContext } from "../rpc/context";
import { outputRevisionBodyKey } from "./os-output-revision-body-store";
import { outputBodyShape, runOutputBodySweep } from "./output-body-sweep";
import {
	createOsOutput,
	createOsOutputRevision,
	getOsOutputRevision,
} from "./workspace-output-revisions";

const gzip = (text: string) =>
	new Response(
		new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
	).arrayBuffer();

const scope = { organizationId: "org-1", workspaceId: "ws-1" };

async function fixture() {
	const { db } = await createWorkspaceTestCore("org-1");
	const { runtime } = workspaceOutputFixture(db);
	const objects = new Map<string, ArrayBuffer>();
	const bucket = {
		put: async (key: string, value: ArrayBuffer) =>
			void objects.set(key, value),
		get: async (key: string) => {
			const value = objects.get(key);
			return value ? { arrayBuffer: async () => value } : null;
		},
	};
	const author = {
		organizationId: "org-1",
		createdByKind: "user" as const,
		createdById: "user-1",
		createdAt: "2026-01-01",
	};
	/** Point a saved revision at a body as an earlier writer stored it. */
	const storeAsBefore = async (revisionId: string, body: string) => {
		const stored = (await runtime.outputQuery(scope, {
			op: "revision",
			revisionId,
		}))!;
		const contentSha256 = await sha256Hex(body);
		const bodyR2Key = outputRevisionBodyKey("org-1", contentSha256);
		objects.set(bodyR2Key, await gzip(body));
		expect(
			await runtime.outputQuery(scope, {
				op: "rebody",
				revisionId,
				previousSha256: stored.contentSha256!,
				bodyR2Key,
				contentSha256,
				contentBytes: new TextEncoder().encode(body).byteLength,
			}),
		).toBe(true);
		return contentSha256;
	};
	const save = async (id: string, kind: OsOutputContent["kind"]) => {
		await createOsOutput(
			db,
			{
				...author,
				id,
				workspaceId: "ws-1",
				kind,
				title: id,
				status: "active",
				currentRevisionId: `${id}-1`,
				updatedAt: "2026-01-01",
			},
			{
				...author,
				id: `${id}-1`,
				outputId: id,
				revision: 1,
				content: JSON.stringify({ kind: "document", blocks: [] }),
				accessEnvelope: '{"version":1,"sources":[]}',
			},
			bucket as never,
		);
		return `${id}-1`;
	};
	const run = async (rewrite: boolean) => {
		const rows: ProductionReportRow[] = [];
		let cursor: string | undefined;
		let complete = false;
		do {
			const page = await runOutputBodySweep(
				{
					context: {
						db,
						env: { R2_BUCKET: bucket, WORKSPACE_RUNTIME: runtime },
					} as unknown as BaseContext,
					organizationId: "org-1",
					cursor,
					// Out of time after one batch, so every call has to resume.
					deadline: Date.now(),
					now: new Date(),
				},
				{ rewrite },
			);
			rows.push(...page.rows);
			cursor = page.nextCursor ?? undefined;
			complete = page.complete;
		} while (cursor);
		const results: Record<string, number> = {};
		for (const row of rows)
			if (row.check === "bodies") {
				const key = `${String(row.kind)}: ${String(row.result)}`;
				results[key] = (results[key] ?? 0) + Number(row.revisions);
			}
		return { rows, results, complete };
	};
	const read = async (revisionId: string) =>
		JSON.parse(
			(await getOsOutputRevision(
				db,
				{ organizationId: "org-1", revisionId },
				bucket as never,
			))!.content,
		) as OsOutputContent;
	return { db, runtime, bucket, author, storeAsBefore, save, run, read };
}

it("stores every old body in the current shape and leaves one it cannot keep intact", async () => {
	const f = await fixture();
	const flat = {
		kind: "sheet" as const,
		columns: ["A", "B"],
		rows: [[1, "x"]],
	};
	const workbook = workbookFromProjection(flat);
	workbook.sheets[0]!.rows[0]![0]!.format = { bold: true };
	workbook.sheets.push({
		...structuredClone(workbook.sheets[0]!),
		id: "second",
		name: "Second",
	});
	const inline = { ...flat, workbook };
	// The flat copy left out an empty row, and shows an older formula result.
	workbook.sheets[0]!.rows.push([
		{ input: "", value: null },
		{ input: "", value: null },
	]);
	const stale = structuredClone(inline);
	stale.workbook.sheets[0]!.rows[0]![0] = { input: "=1+1", value: 2 };
	const staleSha256 = await f.storeAsBefore(
		await f.save("stale", "sheet"),
		JSON.stringify(stale),
	);

	const sheetId = await f.save("sheet", "sheet");
	const previousSha256 = await f.storeAsBefore(sheetId, JSON.stringify(inline));
	await f.storeAsBefore(await f.save("flat", "sheet"), JSON.stringify(flat));

	const raw = JSON.stringify({ cells: { "column:0": 7 }, overflow: [] });
	const digest = await sha256Hex(raw);
	const rowBlocks = {
		sheetBlocks: 1,
		content: { kind: "sheet", columns: ["A"], rows: [] },
		tables: [
			{
				id: "flat",
				columns: ["column:0"],
				rows: [{ id: "row:0", digest, bytes: raw.length, contentBytes: 3 }],
			},
		],
	};
	await f.bucket.put(`os-sheet-blocks/v1/org-1/${digest}.gz`, await gzip(raw));
	await f.storeAsBefore(
		await f.save("blocks", "sheet"),
		JSON.stringify(rowBlocks),
	);

	const blocks = [{ type: "paragraph", text: "Grüße" }];
	const textId = await f.save("text", "document");
	expect(
		(
			await createOsOutputRevision(
				f.db,
				{
					...f.author,
					id: "text-2",
					outputId: "text",
					content: JSON.stringify({ kind: "document", blocks }),
					accessEnvelope: '{"version":1,"sources":[]}',
					expectedRevision: 1,
				},
				f.bucket as never,
			)
		).ok,
	).toBe(true);
	await f.storeAsBefore(textId, JSON.stringify({ kind: "document", blocks }));
	await f.storeAsBefore(
		await f.save("slides", "presentation"),
		JSON.stringify({
			kind: "presentation",
			slides: [{ title: "One", bullets: ["a"] }],
		}),
	);
	// Two columns under one id cannot both be kept in a chunk.
	const broken = structuredClone(inline);
	broken.workbook.sheets[0]!.columns[1]!.id =
		broken.workbook.sheets[0]!.columns[0]!.id;
	const brokenId = await f.save("broken", "sheet");
	const brokenSha256 = await f.storeAsBefore(brokenId, JSON.stringify(broken));

	const before = {
		"sheet: inline_sheet": 3,
		"sheet: sheet_without_workbook": 1,
		"sheet: row_block_sheet": 1,
		"document: document_without_rich_text": 1,
		"document: current": 1,
		"presentation: presentation_without_deck": 1,
	};
	const counted = await f.run(false);
	expect(counted).toMatchObject({ results: before, complete: true });
	expect(
		counted.rows.filter((row) => row.check === "flat_copy_differs"),
	).toEqual([
		expect.objectContaining({
			sheets: 1,
			cells: 1,
			formulas: 1,
			emptyInFlat: 0,
			otherLabels: 0,
		}),
	]);
	const original = {
		check: "flat_copy",
		outputId: "stale",
		revision: 1,
		current: true,
		cells: 1,
		sha256: staleSha256,
	};
	expect(counted.rows).toContainEqual(expect.objectContaining(original));
	// Counting changes nothing.
	expect((await f.run(false)).results).toEqual(before);

	const rewrite = await f.run(true);
	expect(rewrite.complete).toBe(false);
	// The rewrite names the body it replaced, so it can be put back.
	expect(rewrite.rows).toContainEqual(expect.objectContaining(original));
	expect(rewrite.rows).toContainEqual({
		check: "failed",
		outputId: "broken",
		revision: 1,
		result: "not_rewritten: inline_sheet",
	});
	expect((await f.run(false)).results).toEqual({
		"sheet: inline_sheet": 1,
		"sheet: current": 4,
		"document: current": 2,
		"presentation: current": 1,
	});

	const stored = (await f.runtime.outputQuery(scope, {
		op: "revision",
		revisionId: sheetId,
	}))!;
	expect(stored.contentSha256).not.toBe(previousSha256);
	expect(
		await getWorkspaceOutputIndexRevision(f.db, {
			organizationId: "org-1",
			revisionId: textId,
		}),
	).toMatchObject({
		contentSha256: (await f.runtime.outputQuery(scope, {
			op: "revision",
			revisionId: textId,
		}))!.contentSha256,
	});
	// The workbook stays as it was; the flat copy now follows it.
	expect(await f.read(sheetId)).toEqual({
		...inline,
		rows: [
			[1, "x"],
			[null, null],
		],
	});
	expect(await f.read("stale-1")).toMatchObject({
		workbook: stale.workbook,
		rows: [
			[2, "x"],
			[null, null],
		],
	});
	expect(await f.read("blocks-1")).toMatchObject({
		columns: ["A"],
		rows: [[7]],
	});
	expect(await f.read(textId)).toMatchObject({ blocks });
	expect(
		(await f.runtime.outputQuery(scope, {
			op: "revision",
			revisionId: brokenId,
		}))!.contentSha256,
	).toBe(brokenSha256);
});

it("does not call an empty document or a video old", () => {
	expect(
		outputBodyShape(
			JSON.stringify({
				kind: "document",
				blocks: [],
				richText: { type: "doc", content: [] },
			}),
		),
	).toBe("current");
	expect(outputBodyShape(JSON.stringify({ kind: "video" }))).toBe("current");
	expect(outputBodyShape("plain text")).toBe("not_output_content");
});
