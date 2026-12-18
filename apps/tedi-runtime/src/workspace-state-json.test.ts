import assert from "node:assert/strict";
import { queryJsonValue, updateJsonValue } from "./workspace-state/extras";

for (const property of ["__proto__", "constructor", "prototype"]) {
	const input = { items: [{ [property]: { name: "original" } }] };
	const propertyPath = `.items[0].${property}`;

	assert.throws(
		() =>
			updateJsonValue(
				input,
				[{ op: "set", path: `${propertyPath}.name`, value: "updated" }],
				"state.json",
			),
		/JSON path contains a reserved property/,
	);
	assert.throws(
		() =>
			updateJsonValue(
				input,
				[{ op: "delete", path: propertyPath }],
				"state.json",
			),
		/JSON path contains a reserved property/,
	);
	assert.throws(
		() => queryJsonValue(input, propertyPath),
		/JSON path contains a reserved property/,
	);
}
