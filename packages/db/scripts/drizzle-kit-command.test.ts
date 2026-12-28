import { describe, expect, it } from "vite-plus/test";
import {
	DrizzleKitCommandError,
	assertMatchingExitCode,
	parseDrizzleKitResponse,
	requireOk,
	requireNoChanges,
} from "./drizzle-kit-command";

describe("Drizzle Kit machine-readable commands", () => {
	const noChanges = parseDrizzleKitResponse(
		'{"status":"no_changes","dialect":"sqlite"}',
	);

	it.each([
		['{"status":"ok","dialect":"sqlite"}', 0],
		['{"status":"no_changes","dialect":"sqlite"}', 0],
		['{"status":"missing_hints","unresolved":[]}', 2],
		['{"status":"error","error":{"code":"check_error","kind":"conflicts"}}', 1],
	])("requires the Drizzle Kit exit code for %s", (payload, exitCode) => {
		const response = parseDrizzleKitResponse(payload);
		expect(() => assertMatchingExitCode(response, exitCode)).not.toThrow();
		expect(() =>
			assertMatchingExitCode(response, exitCode === 0 ? 1 : 0),
		).toThrow(DrizzleKitCommandError);
	});

	it.each(["", "not-json", "{}", '{"status":"future"}'])(
		"fails closed for malformed output %j",
		(payload) => {
			expect(() => parseDrizzleKitResponse(payload)).toThrow(
				DrizzleKitCommandError,
			);
		},
	);

	it("reports explain drift with readable SQL and structured details", () => {
		const response = parseDrizzleKitResponse(
			'{"status":"ok","dialect":"sqlite","statements":["ALTER TABLE users ADD COLUMN handle text;",{"sql":"DROP TABLE work_item_sources;"},{"kind":"recreate_table"}]}',
		);

		expect(() => requireNoChanges(response, "Schema check")).toThrow(
			'Schema check detected 3 pending SQL statement(s).\nALTER TABLE users ADD COLUMN handle text;\nDROP TABLE work_item_sources;\n{"kind":"recreate_table"}',
		);
	});

	it("accepts only the explicit ok migration-history result", () => {
		const ok = parseDrizzleKitResponse('{"status":"ok","dialect":"sqlite"}');
		expect(() => requireOk(ok, "History check")).not.toThrow();
		expect(() => requireOk(noChanges, "History check")).toThrow(
			DrizzleKitCommandError,
		);
	});
});
