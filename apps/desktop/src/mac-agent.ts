import { createServer } from "node:net";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { app } from "electron";
import { log } from "./log";

export interface MacJob {
	task: string;
	progress: (phase: string) => void;
	signal: AbortSignal;
	finish: (message: string) => void;
}

// One request per connection. Only the local panel can start capture or approve input.
export function listenForMacTasks(run: (job: MacJob) => void) {
	const path = join(
		homedir(),
		app.isPackaged ? ".tedix-mac.sock" : ".tedix-mac-dev.sock",
	);
	const server = createServer((socket) => {
		const controller = new AbortController();
		const id = randomUUID(),
			started = Date.now();
		let buffer = "",
			submitted = false,
			finished = false;
		const finish = (message: string) => {
			if (finished) return;
			finished = true;
			if (submitted)
				log(
					`Mac request ${id} ${message.startsWith("done:") ? "completed" : "stopped"} ${Date.now() - started}ms`,
				);
			if (!socket.destroyed) {
				socket.end(JSON.stringify({ id, message }) + "\n");
				socket.destroySoon();
			}
		};
		const deadline = setTimeout(() => {
			finish("Desktop request expired.");
			controller.abort();
			socket.destroySoon();
		}, 120000);
		socket.once("close", () => clearTimeout(deadline));
		socket.on("error", () => socket.destroy());
		socket.on("close", () => {
			finish("Disconnected.");
			controller.abort();
		});
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => {
			if (submitted || finished) return;
			buffer += chunk;
			if (buffer.length > 16384) return socket.destroy();
			if (!buffer.includes("\n")) return;
			let task,
				stream = false;
			try {
				const request = JSON.parse(buffer);
				task = request?.task;
				stream = request?.stream === true;
			} catch {
				return socket.destroy();
			}
			if (
				typeof task !== "string" ||
				!task.trim() ||
				task.length > 2000 ||
				/[\p{Cc}\p{Bidi_Control}]/u.test(task.replaceAll("\n", ""))
			)
				return finish("Invalid request.");
			submitted = true;
			const progress = (phase: string) => {
				if (stream && !finished && !socket.destroyed)
					socket.write(JSON.stringify({ id, phase }) + "\n");
			};
			progress("waiting");
			run({ task, signal: controller.signal, finish, progress });
		});
	});
	server.maxConnections = 8;
	server.on("error", () => log("Mac request socket unavailable"));
	// Desktop holds the single-instance lock for this build.
	const old = lstatSync(path, { throwIfNoEntry: false });
	if (old) {
		if (!old.isSocket() || old.uid !== process.getuid?.()) return;
		unlinkSync(path);
	}
	server.listen(path, () => chmodSync(path, 0o600));
	app.once("will-quit", () => server.close());
}
