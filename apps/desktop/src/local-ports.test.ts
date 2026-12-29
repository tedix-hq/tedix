/// <reference types="bun-types" />
import { expect, test } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:net";
import { chooseLocalPorts, localAddress } from "./local-ports";

test("another program keeps its port and the workspace takes a free one", async () => {
	const other = createServer().listen(0, "::1");
	await once(other, "listening");
	const address = other.address();
	if (!address || typeof address === "string") throw new Error("no port");
	const { port } = address;
	try {
		const chosen = await chooseLocalPorts({
			api: port,
			os: port + 1,
			mcp: port + 2,
			chatViews: port + 3,
		});
		expect(chosen.api).not.toBe(port);
		expect(new Set(Object.values(chosen)).size).toBe(4);
		expect(localAddress("api")).toBe(`http://localhost:${chosen.api}`);
		expect(other.listening).toBe(true);
	} finally {
		other.close();
	}
});
