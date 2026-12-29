import { createConnection } from "node:net";

export const LOCAL_API_URL = `http://localhost:${process.env.TEDIX_LOCAL_API_PORT || "8790"}`;
export const LOCAL_OS_URL = `http://localhost:${process.env.TEDIX_LOCAL_OS_PORT || "3030"}`;
export const LOCAL_MCP_URL = `http://localhost:${process.env.TEDIX_LOCAL_MCP_PORT || "3000"}`;
/** Renders chat views for the MCP gateway. */
export const LOCAL_MCP_UI_URL = `http://localhost:${process.env.TEDIX_LOCAL_MCP_UI_PORT || "3001"}`;

function isPortInUse(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = createConnection({ host: "localhost", port });
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
	});
}

export async function assertLauncherPortsAvailable(): Promise<void> {
	const ports = [
		["Tedix API", LOCAL_API_URL, "TEDIX_LOCAL_API_PORT"],
		["Tedix MCP gateway", LOCAL_MCP_URL, "TEDIX_LOCAL_MCP_PORT"],
		["Tedix OS", LOCAL_OS_URL, "TEDIX_LOCAL_OS_PORT"],
		["Tedix chat views", LOCAL_MCP_UI_URL, "TEDIX_LOCAL_MCP_UI_PORT"],
	] as const;
	for (const [label, url, setting] of ports) {
		const port = Number(new URL(url).port);
		if (await isPortInUse(port))
			throw new Error(
				`Port ${port}, which the ${label} needs, is already in use. If Tedix runs in another terminal, stop it there with Ctrl+C. Otherwise put another port in front of the same command: ${setting}=${port + 100}`,
			);
	}
}
