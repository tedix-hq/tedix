import { describe, expect, it, vi } from "vite-plus/test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyProductionMigrations } from "./apply-production-migrations";
import { readMigrationManifest } from "./check-live-migration-ledger";

const names = readMigrationManifest().migrations.map(({ name }) => name);
const toolClassMigration = names.indexOf(
	"20261114160256_require-tool-class/migration.sql",
);

function upgrade({
	firstPending = names.length - 1,
	hasTools = 0,
	bookmark = "bookmark-1",
	applyError,
	recorded = true,
}: {
	firstPending?: number;
	hasTools?: number | string;
	bookmark?: string;
	applyError?: Error;
	recorded?: boolean;
} = {}) {
	const events: string[] = [];
	let applied = names.slice(0, firstPending);
	const optimize = vi.fn(() =>
		JSON.stringify([{ success: true, results: [] }]),
	);
	const run = vi.fn((args: string[]) => {
		const sql = args[args.indexOf("--command") + 1];
		if (sql === "SELECT name FROM tedix_drizzle_migrations ORDER BY id") {
			events.push("ledger");
			return JSON.stringify([
				{ success: true, results: applied.map((name) => ({ name })) },
			]);
		}
		if (sql?.includes("AS has_tools")) {
			events.push("tool class check");
			return JSON.stringify([
				{ success: true, results: [{ has_tools: hasTools }] },
			]);
		}
		if (args[1] === "time-travel") {
			events.push("recovery point");
			return JSON.stringify({ bookmark });
		}
		if (args[1] === "migrations" && args[2] === "apply") {
			events.push("apply");
			if (recorded) applied = names;
			if (applyError) throw applyError;
			return "";
		}
		if (sql === "PRAGMA optimize") {
			events.push("optimize");
			return optimize();
		}
		throw new Error(`Unexpected Wrangler command: ${args.join(" ")}`);
	});
	const publish = vi.fn((_name: string, fresh: boolean) => {
		events.push(fresh ? "activation" : "preflight");
	});
	return { events, optimize, run, publish };
}

describe("production D1 migration orchestration", () => {
	it("preflights, captures recovery, applies, and verifies before activation and maintenance", () => {
		const fixture = upgrade({ firstPending: toolClassMigration });
		const directory = mkdtempSync(join(tmpdir(), "tedix-migration-summary-"));
		const summaryPath = join(directory, "summary.md");
		vi.stubEnv("GITHUB_STEP_SUMMARY", summaryPath);
		try {
			applyProductionMigrations(fixture);

			expect(fixture.events).toEqual([
				"ledger",
				"tool class check",
				"preflight",
				"recovery point",
				"apply",
				"ledger",
				"activation",
				"optimize",
			]);
			expect(fixture.publish.mock.calls).toEqual([
				[names[toolClassMigration - 1], false],
				[names.at(-1), true],
			]);
			for (const [args] of fixture.run.mock.calls) {
				expect(args[args[1] === "execute" ? 2 : 3]).toBe("DB");
				expect(args[args.indexOf("--config") + 1]).toBe("wrangler.jsonc");
			}
			expect(readFileSync(summaryPath, "utf8")).toContain(
				"wrangler d1 time-travel restore DB --config wrangler.jsonc --bookmark bookmark-1",
			);

			fixture.events.length = 0;
			applyProductionMigrations(fixture);
			expect(fixture.events).toEqual(["ledger"]);
		} finally {
			vi.unstubAllEnvs();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("refuses migration when the active publication protocol is unavailable", () => {
		const fixture = upgrade();
		fixture.publish.mockImplementation(() => {
			throw new Error("unsupported publication protocol");
		});

		expect(() => applyProductionMigrations(fixture)).toThrow(
			"unsupported publication protocol",
		);
		expect(fixture.events).toEqual(["ledger"]);
	});

	it.each([1, "0"])(
		"refuses a lossy tool class upgrade when the preservation check returns %j",
		(hasTools) => {
			const fixture = upgrade({ firstPending: toolClassMigration, hasTools });

			expect(() => applyProductionMigrations(fixture)).toThrow(
				"Refusing the lossy require-tool-class migration",
			);
			expect(fixture.events).toEqual(["ledger", "tool class check"]);
		},
	);

	it("refuses to apply migrations without a recovery bookmark", () => {
		const fixture = upgrade({ bookmark: "" });

		expect(() => applyProductionMigrations(fixture)).toThrow(
			"missing a bookmark",
		);
		expect(fixture.events).not.toContain("apply");
	});

	it("continues after an apply error if the ledger records the migration", () => {
		const fixture = upgrade({ applyError: new Error("duplicate column") });

		applyProductionMigrations(fixture);

		expect(fixture.publish).toHaveBeenLastCalledWith(names.at(-1), true);
	});

	it("propagates an apply error if the ledger still has a pending migration", () => {
		const applyError = new Error("duplicate column");
		const fixture = upgrade({ applyError, recorded: false });

		expect(() => applyProductionMigrations(fixture)).toThrow(applyError);
		expect(fixture.events).not.toContain("activation");
	});

	it("propagates a failed activation acknowledgment before maintenance", () => {
		const fixture = upgrade();
		fixture.publish.mockImplementation((_name, fresh) => {
			if (fresh) throw new Error("publication deadline exceeded");
		});

		expect(() => applyProductionMigrations(fixture)).toThrow(
			"publication deadline exceeded",
		);
		expect(fixture.events).not.toContain("optimize");
	});

	it.each([
		[
			"D1 rejects the command",
			() => {
				throw new Error("D1 7429: too many resources");
			},
			"D1 7429",
		],
		[
			"D1 returns an unsuccessful result",
			() => JSON.stringify([{ success: false }]),
			"did not return a successful D1 result",
		],
	] as const)(
		"keeps a verified migration when %s",
		(_scenario, optimize, error) => {
			const fixture = upgrade();
			fixture.optimize.mockImplementation(optimize);
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			try {
				applyProductionMigrations(fixture);

				expect(warn).toHaveBeenCalledWith(expect.stringContaining(error));
				expect(fixture.publish).toHaveBeenLastCalledWith(names.at(-1), true);
			} finally {
				warn.mockRestore();
			}
		},
	);
});
