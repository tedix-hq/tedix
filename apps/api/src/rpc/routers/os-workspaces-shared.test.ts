import { describe, expect, it } from "vite-plus/test";
import { uniqueConstraintTable } from "./os-workspaces-shared";

function postgresViolation(constraint: string) {
	const driver = Object.assign(
		new Error(`duplicate key value violates unique constraint "${constraint}"`),
		{ code: "23505", constraint },
	);
	const wrapped = new Error("insert into os_blueprints ...", { cause: driver });
	wrapped.name = "DrizzleQueryError";
	return wrapped;
}

describe("unique constraint helpers", () => {
	it("maps a Postgres blueprint-name violation to its table", () => {
		expect(
			uniqueConstraintTable(postgresViolation("os_blueprints_org_name_unique")),
		).toBe("os_blueprints");
		expect(
			uniqueConstraintTable(postgresViolation("os_workspaces_org_name_unique")),
		).toBe("os_workspaces");
	});

	it("still parses the D1 message", () => {
		const driver = new Error(
			"UNIQUE constraint failed: os_workspaces.organization_id, os_workspaces.name",
		);
		expect(uniqueConstraintTable(new Error("sql", { cause: driver }))).toBe(
			"os_workspaces",
		);
	});
});
