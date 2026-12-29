import { expect, spyOn, test } from "bun:test";
import { LOCAL_API_URL, LOCAL_MCP_URL, LOCAL_OS_URL } from "./lib/local-ports";
import { waitUntilReady } from "./lib/local-wait";
import { waitForLocalDemo } from "./local-stack";

test("a slow gateway does not delay the first OS probe, but must be healthy before launch", async () => {
	const gateway = Promise.withResolvers<Response>();
	const requests: string[] = [];
	const probe = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = String(input);
		requests.push(url);
		if (url === LOCAL_MCP_URL + "/health") return gateway.promise;
		if (url === LOCAL_API_URL + "/health")
			return Response.json({ status: "ok", service: "api" });
		return new Response("<title>Tedix OS</title>");
	});
	try {
		const ready = waitForLocalDemo({
			used: () => 0,
			signal: new AbortController().signal,
			stuckAfterMs: 100,
		});
		const started = [...requests];
		gateway.resolve(Response.json({ status: "ok", service: "wrong" }));
		await expect(ready).rejects.toThrow("Could not start the MCP gateway");
		expect(started).toContain(LOCAL_OS_URL);
	} finally {
		probe.mockRestore();
	}
});

test("a start waits while the servers still work, and stops when they do not", async () => {
	let used = 0;
	let working = true;
	const wait = waitUntilReady(async () => false, "the API", {
		used: () => (working ? (used += 20) : used),
		signal: new AbortController().signal,
		stuckAfterMs: 100,
	});
	expect(await Promise.race([wait, Bun.sleep(500)])).toBeUndefined();
	working = false;
	await expect(wait).rejects.toThrow("Could not start the API: nothing moved");
});

test("a start ends at once when a server stops", async () => {
	const ended = new AbortController();
	const wait = waitUntilReady(
		(signal) =>
			new Promise((settle) =>
				signal.addEventListener("abort", () => settle(false)),
			),
		"the API",
		{ used: () => 0, signal: ended.signal },
	);
	ended.abort(new Error("stack exited with 1"));
	await expect(wait).rejects.toThrow("stack exited with 1");
});
