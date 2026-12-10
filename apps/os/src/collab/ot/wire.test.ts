// @vitest-environment node
import { describe, expect, it } from "vite-plus/test";
import type { CollabVerifiedIdentity } from "../presence";
import {
	type CodeChangeRow,
	parseCodeChangeRow,
	selectUnappliedRows,
} from "./wire";

const author: CollabVerifiedIdentity = {
	key: "opaque-ada",
	displayName: "Ada",
	kind: "human",
	role: "owner",
	verified: true,
};

function row(revision: number, generation = 0): CodeChangeRow {
	return {
		generation,
		revision,
		timestampMs: 1_000 + revision,
		author,
		change: [["content", { set: `v${revision}` }]],
	};
}

describe("parseCodeChangeRow", () => {
	it("rejects a row with no verified author, revision 0, or a bad echo", () => {
		expect(parseCodeChangeRow({ ...row(1), author: { key: "x" } })).toBeNull();
		expect(
			parseCodeChangeRow({ ...row(1), author: { ...author, verified: false } }),
		).toBeNull();
		expect(parseCodeChangeRow({ ...row(1), revision: 0 })).toBeNull();
		expect(
			parseCodeChangeRow({
				...row(1),
				submission: { clientId: "cli", seq: 0 },
			}),
		).toBeNull();
	});
});

describe("selectUnappliedRows", () => {
	it("deduplicates rows a reconnecting subscriber has already applied", () => {
		const applied = { generation: 0, revision: 2 };
		expect(
			selectUnappliedRows(applied, [row(1), row(2), row(3), row(4)]),
		).toEqual([row(3), row(4)]);
		// The whole replay is already applied: nothing to do, and no error.
		expect(selectUnappliedRows(applied, [row(1), row(2)])).toEqual([]);
	});

	it("refuses a gap rather than mistransforming across it", () => {
		expect(
			selectUnappliedRows({ generation: 0, revision: 1 }, [row(3)]),
		).toBeNull();
	});

	it("refuses rows from another generation", () => {
		expect(
			selectUnappliedRows({ generation: 0, revision: 0 }, [row(1, 1)]),
		).toBeNull();
	});
});
