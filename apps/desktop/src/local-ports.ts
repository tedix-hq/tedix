import { createConnection, createServer } from "node:net";

/** The ports the bundled local server uses, and the usual one for each. */
const USUAL = { api: 8790, os: 3030, mcp: 3000, chatViews: 3001 };
export type LocalPorts = typeof USUAL;

let ports: LocalPorts = USUAL;

export const localPorts = (): LocalPorts => ports;
export const localAddress = (part: keyof LocalPorts): string =>
	`http://localhost:${ports[part]}`;

function answers(port: number, host: string): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = createConnection({ host, port });
		const done = (used: boolean) => {
			socket.destroy();
			resolve(used);
		};
		// A frozen program still holds its port.
		socket.setTimeout(1_000, () => done(true));
		socket.once("connect", () => done(true));
		socket.once("error", () => done(false));
	});
}

const inUse = async (port: number) =>
	(await Promise.all(["127.0.0.1", "::1"].map((host) => answers(port, host))))
		// Another program can listen on either address of localhost.
		.includes(true);

function anyFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "localhost", () => {
			const address = server.address();
			const port = address && typeof address === "object" ? address.port : 0;
			server.close(() => resolve(port));
		});
	});
}

/**
 * Takes the usual ports, and another one where a different program already
 * listens. The next choices are fixed, so the workspace usually keeps its
 * address, and with it what the pages saved in the browser.
 */
export async function chooseLocalPorts(
	usual: LocalPorts = USUAL,
): Promise<LocalPorts> {
	const taken = new Set<number>(Object.values(usual));
	const choose = async (port: number) => {
		if (!(await inUse(port))) return port;
		for (let other = port + 100; other <= port + 500; other += 100)
			if (!taken.has(other) && !(await inUse(other))) return other;
		return anyFreePort();
	};
	const chosen = { ...usual };
	for (const part of ["api", "os", "mcp", "chatViews"] as const) {
		chosen[part] = await choose(usual[part]);
		taken.add(chosen[part]);
	}
	return (ports = chosen);
}
