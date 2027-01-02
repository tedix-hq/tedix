import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { MACHINE_BROWSER_PICTURE_MAX_CHARS } from "@tedix/api-contract/schemas/machine-constants";
import {
	BROWSER_REQUEST_UNKNOWN,
	BrowserCallSchema,
	browserSocketNames,
} from "@tedix/api-contract/schemas/machine-tool-inputs";
import { computer } from "./computer";
import type { MachineToolHandler } from "./machine-tool-handlers";

function sockets(home = homedir()) {
	return Object.values(browserSocketNames)
		.map((name) => join(home, name))
		.filter((path) => {
			const stat = lstatSync(path, { throwIfNoEntry: false });
			return (
				stat?.isSocket() &&
				stat.uid === process.getuid?.() &&
				!(stat.mode & 0o077)
			);
		});
}
export function desktopBrowserAvailable() {
	if (process.platform !== "darwin" && process.platform !== "linux")
		return false;
	return sockets().length > 0;
}
export function desktopBrowser(
	organization?: string,
	home = homedir(),
	channel?: keyof typeof browserSocketNames,
): MachineToolHandler {
	return async (request, context) => {
		const paths = sockets(home).filter(
			(path) => !channel || path === join(home, browserSocketNames[channel]),
		);
		if (!paths.length || !context?.requestedBy)
			throw Error(
				`A Tedi and a running Tedix Desktop on this ${computer} are required`,
			);
		const call = BrowserCallSchema.parse({
			organization,
			chat: context.commandSession,
			requestedBy: context.requestedBy,
			request,
		});
		const path = await selectBrowser(paths, call, context.signal);
		const largePicture =
			call.request.action === "take_picture" && context.largePicture;
		if (largePicture || context.browserMessageAt !== undefined) {
			try {
				return await requestBrowser(
					path,
					{
						...call,
						...(largePicture ? { largePicture: true } : {}),
						browserMessageAt: context.browserMessageAt,
					},
					context.signal,
				);
			} catch (error) {
				// Older apps reject the extra field before running the action.
				if (
					!(error instanceof Error) ||
					error.message !== BROWSER_REQUEST_UNKNOWN
				)
					throw error;
			}
		}
		return requestBrowser(path, call, context.signal);
	};
}

type Call = ReturnType<typeof BrowserCallSchema.parse>;
async function selectBrowser(
	paths: string[],
	call: Call,
	signal?: AbortSignal,
) {
	if (paths.length === 1 && !("tab" in call.request)) return paths[0]!;
	const probe = {
		route: call.chat,
		...("tab" in call.request ? { tab: call.request.tab } : {}),
	};
	const matches = await Promise.all(
		paths.map(async (path) => {
			try {
				return await requestBrowser(path, probe, signal);
			} catch (error) {
				// Older Stable only understands actions. A dead socket is never a candidate.
				return error instanceof Error &&
					error.message === BROWSER_REQUEST_UNKNOWN
					? "legacy"
					: null;
			}
		}),
	);
	for (const choice of "tab" in call.request
		? ["active-owner", "owner", "legacy"]
		: ["active-owner", "owner", "focused", "chat", "legacy", "none"]) {
		const index = matches.indexOf(choice);
		if (index >= 0) return paths[index]!;
	}
	throw Error("No running Tedix Desktop browser");
}
function requestBrowser(
	path: string,
	call: Call | { route: string; tab?: string },
	signal?: AbortSignal,
) {
	const maxChars =
		"largePicture" in call && call.largePicture
			? MACHINE_BROWSER_PICTURE_MAX_CHARS + 1_000
			: 128_000;
	return new Promise<string>((resolve, reject) => {
		const socket = createConnection({ path, signal });
		socket.setTimeout("route" in call ? 1500 : 125000, () =>
			socket.destroy(Error("Desktop browser timed out")),
		);
		socket.once("connect", () => socket.write(JSON.stringify(call) + "\n"));
		let data = "";
		socket.setEncoding("utf8").on("data", (part) => {
			data += part;
			if (data.length > maxChars)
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
}
