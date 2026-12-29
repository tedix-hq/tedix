import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

function sockets(home: string) {
	return [".tedix-mac.sock", ".tedix-mac-dev.sock"]
		.map((name) => join(home, name))
		.filter((path) => {
			const s = lstatSync(path, { throwIfNoEntry: false });
			return s?.isSocket() && s.uid === process.getuid?.() && !(s.mode & 0o077);
		});
}
export function macControlAvailable() {
	return process.platform === "darwin" && sockets(homedir()).length === 1;
}
export async function controlMac(
	task: string,
	signal?: AbortSignal,
	home = homedir(),
	progress?: (phase: string) => void,
) {
	if (!task.trim() || task.length > 2000)
		throw Error("Give a Mac task of 1–2000 characters.");
	const paths = sockets(home);
	if (paths.length !== 1)
		throw Error("Open one Tedix Desktop with Control Mac on this Mac.");
	signal?.throwIfAborted();
	return new Promise<{ id: string; message: string }>((resolve, reject) => {
		const socket = createConnection({ path: paths[0]!, signal }, () =>
			socket.write(JSON.stringify({ task, stream: !!progress }) + "\n"),
		);
		socket.setTimeout(125000, () => socket.destroy());
		socket.setEncoding("utf8");
		let data = "";
		socket.on("error", reject);
		socket.on("close", () =>
			reject(Error("Mac request interrupted. Check the Mac before retrying.")),
		);
		socket.on("data", (chunk) => {
			data += chunk;
			if (data.length > 8192) return socket.destroy();
			while (data.includes("\n")) {
				try {
					const end = data.indexOf("\n");
					const result = JSON.parse(data.slice(0, end));
					data = data.slice(end + 1);
					if (progress && typeof result.phase === "string") {
						progress(result.phase);
						continue;
					}
					if (
						typeof result.message === "string" &&
						typeof result.id === "string"
					)
						resolve({ id: result.id, message: result.message });
					else reject(Error("Invalid Desktop response"));
				} catch {
					reject(Error("Invalid Desktop response"));
				}
				return socket.destroy();
			}
		});
	});
}

export async function macSession() {
	const { createInterface } = await import("node:readline");
	const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
	const emit = (data: object) => console.log(JSON.stringify(data));
	let active: { id: string; controller: AbortController } | undefined;
	const used = new Set<string>();
	try {
		for await (const line of lines) {
			let request;
			try {
				request = JSON.parse(line);
			} catch {
				emit({ error: "Expected a JSON line." });
				continue;
			}
			const { id, task, cancel } = request ?? {};
			if (typeof id !== "string" || !id.trim() || id.length > 128) {
				emit({ error: "Give a request ID." });
				continue;
			}
			if (cancel === true) {
				if (active?.id === id) active.controller.abort();
				else emit({ id, error: "No matching request." });
				continue;
			}
			if (active || used.has(id) || typeof task !== "string") {
				emit({
					id,
					error: "Wait for completion and provide a new ID and task.",
				});
				continue;
			}
			used.add(id);
			const controller = new AbortController();
			active = { id, controller };
			void controlMac(task, controller.signal, homedir(), (phase) =>
				emit({ id, phase }),
			)
				.then(
					(result) => emit({ id, result }),
					(e) =>
						emit({
							id,
							error: controller.signal.aborted ? "Cancelled." : String(e),
						}),
				)
				.finally(() => {
					active = undefined;
				});
		}
	} finally {
		active?.controller.abort();
	}
}
