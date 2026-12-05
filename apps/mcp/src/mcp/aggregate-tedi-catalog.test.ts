import { expect, it } from "vite-plus/test";
import snapshot from "./aggregate-tedi-catalog.generated.json";
import {
	aggregateTediCatalog,
	validateCatalogTools,
} from "./aggregate-tedi-catalog-source";

it("keeps the runtime tedi catalog identical to its contract-backed source", () => {
	expect(snapshot).toEqual(JSON.parse(JSON.stringify(aggregateTediCatalog)));
});

it.each([
	["skills_list", "not verb-first"],
	["listSkills", "not snake_case"],
])("rejects %s when building the catalog", (name, violation) => {
	const spec = { ...aggregateTediCatalog.full[0]!, name };
	expect(() => validateCatalogTools("full", [spec])).toThrow(
		`Aggregate tedi catalog (full): "${name}" is ${violation}`,
	);
});
