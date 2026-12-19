import assert from "node:assert/strict";
import { queryJsonValue, updateJsonValue } from "./workspace-state/json-path";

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

const items = ["original"];
for (const path of ["[-1]", "[x]", "[1e9]", "[1.5]", "[]", "[100001]"]) {
	const error = { message: `Invalid JSON path: ${path}` };
	assert.throws(() => queryJsonValue(items, path), error);
	assert.throws(
		() =>
			updateJsonValue(items, [{ op: "set", path, value: "new" }], "state.json"),
		error,
	);
	assert.throws(
		() => updateJsonValue(items, [{ op: "delete", path }], "state.json"),
		error,
	);
}

assert.equal(queryJsonValue(items, "[0]"), "original");
assert.equal(queryJsonValue(items, "[100000]"), undefined);
assert.deepEqual(
	updateJsonValue(
		items,
		[{ op: "set", path: "[0]", value: "new" }],
		"state.json",
	).value,
	["new"],
);
assert.deepEqual(
	updateJsonValue(items, [{ op: "delete", path: "[0]" }], "state.json").value,
	[],
);
