import { expect, it } from "bun:test";
import { findBypasses } from "./lint-do-jurisdiction-scanner.ts";

it("reports executable namespace bypasses on their source lines", () => {
	const source = [
		"// env.NS.idFromName(name)",
		"/* env.NS.getByName(name) */",
		'const example = "env.NS.idFromString(id)";',
		"const generated = `env.NS.getByName(${name})`;",
		"env.NS.idFromName(name);",
		"env.NS.idFromString(id);",
		"env.NS.newUniqueId();",
		"env.NS.getByName(name);",
		"env.NS.jurisdiction('eu');",
		'env.NS["idFromName"](name);',
		"const key = `object/${env.NS.idFromName(name)}`;",
	].join("\n");

	expect(
		findBypasses(source).map(({ line, method }) => [line, method]),
	).toEqual([
		[5, "idFromName"],
		[6, "idFromString"],
		[7, "newUniqueId"],
		[8, "getByName"],
		[9, "jurisdiction"],
		[10, '["idFromName"]'],
		[11, "idFromName"],
	]);
});
