import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	BrowserCallSchema,
	browserSocketName,
} from "@tedix/api-contract/schemas/machine-tool-inputs";
import type { MachineToolHandler } from "./machine-tool-handlers";

const path = join(homedir(), browserSocketName);
export function desktopBrowserAvailable() {
	if (process.platform !== "darwin" && process.platform !== "linux")
		return false;
	const stat = lstatSync(path, { throwIfNoEntry: false });
	return (
		stat?.isSocket() && stat.uid === process.getuid?.() && !(stat.mode & 0o077)
	);
}
export function desktopBrowser(organization?: string): MachineToolHandler {
	return async (request, context) => {
		if (!desktopBrowserAvailable() || !context?.requestedBy)
			throw Error(
				`A Tedi and a running Tedix Desktop on this ${process.platform === "darwin" ? "Mac" : "computer"} are required`,
			);
		const call = BrowserCallSchema.parse({
			organization,
			chat: context.commandSession,
			requestedBy: context.requestedBy,
			request,
		});
		return new Promise<string>((resolve, reject) => {
			const socket = createConnection({ path, signal: context.signal });
			socket.setTimeout(125000, () =>
				socket.destroy(Error("Desktop browser timed out")),
			);
			socket.once("connect", () => socket.write(JSON.stringify(call) + "\n"));
			let data = "";
			socket.setEncoding("utf8").on("data", (part) => {
				data += part;
				if (data.length > 128000)
					socket.destroy(Error("Oversized browser response"));
			});
			socket.on("error", reject).on("end", () => {
				try {
					const response = JSON.parse(data);
					if (typeof response.result === "string") resolve(response.result);
					else reject(Error(response.error || "Browser unavailable"));
				} catch {
					reject(Error("Desktop browser disconnected"));
				}
			});
		});
	};
}
