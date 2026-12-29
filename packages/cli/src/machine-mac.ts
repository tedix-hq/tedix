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
) {
	if (!task.trim() || task.length > 2000)
		throw Error("Give a Mac task of 1–2000 characters.");
	const paths = sockets(home);
	if (paths.length !== 1)
		throw Error("Open one Tedix Desktop with Control Mac on this Mac.");
	signal?.throwIfAborted();
	return new Promise<{ id: string; message: string }>((resolve, reject) => {
		const socket = createConnection({ path: paths[0]!, signal }, () =>
			socket.write(JSON.stringify({ task }) + "\n"),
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
			if (!data.includes("\n")) return;
			try {
				const result = JSON.parse(data);
				if (typeof result.message === "string" && typeof result.id === "string")
					resolve({ id: result.id, message: result.message });
			} catch {
				reject(Error("Invalid Desktop response"));
			} finally {
				socket.destroy();
			}
		});
	});
}
