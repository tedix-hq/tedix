import { strict as assert } from "node:assert";
import { shouldHydrateCodeModeForMcpRequest } from "./mcp-code-mode-hydration";

function hydrates(body: unknown) {
	const request = new Request("https://cto.tedi.tedix.dev/mcp", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	return shouldHydrateCodeModeForMcpRequest(request);
}

function toolCall(name: string) {
	return { jsonrpc: "2.0", id: name, method: "tools/call", params: { name } };
}

for (const method of ["initialize", "server/discover"]) {
	assert.equal(
		await hydrates({ jsonrpc: "2.0", id: 1, method }),
		false,
		`${method} stays lightweight during negotiation`,
	);
}

assert.equal(
	await hydrates({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
	true,
	"tools/list hydrates Code Mode so code appears in discovery",
);
assert.equal(await hydrates(toolCall("code")), true, "code needs Code Mode");
assert.equal(
	await hydrates(toolCall("recover_code_execution")),
	false,
	"native recovery stays available without Code Mode",
);

assert.equal(
	await hydrates([toolCall("read_execution"), toolCall("execute")]),
	true,
	"a later execute call requires Code Mode for the batch",
);
assert.equal(
	await hydrates([
		toolCall("execute_muscle_code"),
		toolCall("save_muscle_code"),
	]),
	false,
	"a batch of configured muscle tools does not need Code Mode",
);
