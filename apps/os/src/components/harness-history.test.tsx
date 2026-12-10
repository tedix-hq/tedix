import type {
	HarnessEvalRun,
	HarnessVersion,
} from "@tedix/api-contract/schemas/harness-version";
import { describe, expect, it } from "vite-plus/test";
import { filterRuns, filterVersions } from "./harness-history";

const version = (
	id: string,
	createdAt: string,
	promotionStatus: HarnessVersion["promotionStatus"],
): HarnessVersion => ({
	id,
	tediId: "tedi-1",
	version: id,
	components: {},
	promotionStatus,
	createdAt,
});
const run = (
	id: string,
	createdAt: string,
	eligible: boolean,
): HarnessEvalRun => ({
	id,
	harnessVersionId: "v1",
	tediId: "tedi-1",
	lane: "validation",
	taskSetId: "set",
	total: 2,
	passed: eligible ? 2 : 1,
	failed: eligible ? 0 : 1,
	meanScore: 0.5,
	eligible,
	createdAt,
});

describe("harness history lists", () => {
	it("orders versions newest first and filters by promotion status", () => {
		const rows = [
			version("old", "2026-11-01T00:00:00.000Z", "active"),
			version("new", "2026-12-01T00:00:00.000Z", "proposed"),
			version("mid", "2026-11-15T00:00:00.000Z", "active"),
		];
		expect(filterVersions(rows, "all").map((v) => v.id)).toEqual([
			"new",
			"mid",
			"old",
		]);
		expect(filterVersions(rows, "active").map((v) => v.id)).toEqual([
			"mid",
			"old",
		]);
		expect(filterVersions(rows, "rejected")).toEqual([]);
	});

	it("orders eval runs newest first and filters by result", () => {
		const rows = [
			run("a", "2026-11-01T00:00:00.000Z", true),
			run("b", "2026-12-01T00:00:00.000Z", false),
		];
		expect(filterRuns(rows, "all").map((r) => r.id)).toEqual(["b", "a"]);
		expect(filterRuns(rows, "passed").map((r) => r.id)).toEqual(["a"]);
		expect(filterRuns(rows, "failed").map((r) => r.id)).toEqual(["b"]);
	});
});
