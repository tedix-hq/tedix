import { expect, spyOn, test } from "bun:test";
import { LOCAL_API_URL, LOCAL_MCP_URL, LOCAL_OS_URL } from "./lib/local-ports";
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
		const ready = waitForLocalDemo(100);
		const started = [...requests];
		gateway.resolve(Response.json({ status: "ok", service: "wrong" }));
		await expect(ready).rejects.toThrow("Local Tedix (MCP gateway)");
		expect(started).toContain(LOCAL_OS_URL);
	} finally {
		probe.mockRestore();
	}
});
