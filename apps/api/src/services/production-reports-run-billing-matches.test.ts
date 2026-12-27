import { getRunArtifact } from "@tedix/db/queries/artifact-reads";
import {
	readDeclaredExportCandidatesForReport,
	readStoredRunResultsForReport,
} from "@tedix/db/queries/run-result-and-export-report";
import { expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/context";
import { runResultAndExportBillingMatches } from "./production-reports-run-billing-matches";

vi.mock("@tedix/db/queries/artifact-reads");
vi.mock("@tedix/db/queries/run-result-and-export-report");

it("counts matches in stored results and decoded export bodies without returning contents", async () => {
	const sensitive =
		"Proof: run settled charge USD 0.4177 provider cost (4,177 credits).";
	vi.mocked(readStoredRunResultsForReport)
		.mockResolvedValueOnce([{ id: "run-a", result: { note: sensitive } }])
		.mockResolvedValueOnce([
			{
				id: "run-b",
				result: { note: "The store sold an item for USD 0.4177." },
			},
		])
		.mockResolvedValueOnce([]);
	const descriptors = ["matched", "clear", "missing", "binary"].map((id) => ({
		version: 1,
		id,
		label: id,
		artifactPath: `outputs/${id}.json`,
		mimeType: "text/plain",
		extension: "txt",
	}));
	vi.mocked(readDeclaredExportCandidatesForReport)
		.mockResolvedValueOnce([
			{
				id: "execution-a",
				organizationId: "test-org",
				runId: "run-a",
				manifest: JSON.stringify({ entry: "example", exports: descriptors }),
			},
		])
		.mockResolvedValueOnce([]);
	const encoded = (text: string) =>
		JSON.stringify({
			value: { bytesBase64Encoded: btoa(text), mimeType: "text/plain" },
		});
	const artifact = {
		outcome: "success",
		sizeBytes: 200,
		contentInline: null,
		contentR2Key: "object-key",
	} as NonNullable<Awaited<ReturnType<typeof getRunArtifact>>>;
	vi.mocked(getRunArtifact)
		.mockResolvedValueOnce(artifact)
		.mockResolvedValueOnce({
			...artifact,
			contentInline: encoded("A store sold an item for USD 0.4177."),
		})
		.mockResolvedValueOnce(null)
		.mockResolvedValueOnce({
			...artifact,
			contentInline: encoded(String.fromCharCode(255)),
		});
	const get = vi
		.fn()
		.mockResolvedValue({ size: 200, text: async () => encoded(sensitive) });
	const context = {
		env: { SKILL_ARTIFACTS: { get } },
	} as unknown as BaseContext;
	const run = (cursor?: string | null) =>
		runResultAndExportBillingMatches({
			context,
			cursor: cursor ?? undefined,
			deadline: Date.now() + 8_000,
			now: new Date(),
			organizationId: "operator-org",
		});

	const results = await run();
	expect(results.rows).toEqual([
		{ location: "skill_runs.result", read: 2, matches: 1 },
	]);
	expect(results.nextCursor).toBe("exports:");
	expect(readStoredRunResultsForReport).toHaveBeenNthCalledWith(
		2,
		context.db,
		"run-a",
		expect.any(Number),
	);
	expect(readStoredRunResultsForReport).toHaveBeenNthCalledWith(
		3,
		context.db,
		"run-b",
		expect.any(Number),
	);
	const exports = await run(results.nextCursor);
	expect(exports.rows).toEqual([
		{
			location: expect.stringContaining("skill_run_artifacts"),
			matches: 1,
			clear: 1,
			nonText: 1,
			unreadable: 1,
			unreadableRevisions: 0,
		},
	]);
	expect(get).toHaveBeenCalledWith("object-key");
	expect(await run(exports.nextCursor)).toMatchObject({
		complete: true,
		nextCursor: null,
	});
});
