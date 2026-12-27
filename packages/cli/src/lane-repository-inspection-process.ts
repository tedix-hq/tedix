import { heavyCommand } from "./utility-clamp";
import { spawn } from "node:child_process";

const HELPER_TIMEOUT_MS = 5_000;

export function runInspectionProcess(
	argv: readonly string[],
	maxBytes: number,
): Promise<{ stdout: string; exitCode: number; timedOut: boolean }> {
	return new Promise((resolve, reject) => {
		const child = spawn(...heavyCommand(argv[0]!, argv.slice(1)), {
			detached: true,
			stdio: ["ignore", "pipe", "ignore"],
		});
		const chunks: Buffer[] = [];
		let bytes = 0;
		let finished = false;
		const kill = () => {
			try {
				if (child.pid) process.kill(-child.pid, "SIGKILL");
			} catch {
				try {
					child.kill("SIGKILL");
				} catch {}
			}
		};
		const timer = setTimeout(() => {
			if (finished) return;
			kill();
		}, HELPER_TIMEOUT_MS);
		child.on("error", (error) => {
			finished = true;
			clearTimeout(timer);
			reject(error);
		});
		child.stdout!.on("data", (chunk: Buffer) => {
			bytes += chunk.length;
			if (bytes <= maxBytes) chunks.push(chunk);
			else kill();
		});
		child.on("exit", (code, signal) => {
			finished = true;
			clearTimeout(timer);
			resolve({
				stdout: Buffer.concat(chunks).toString("utf8"),
				exitCode: code ?? 1,
				timedOut: signal === "SIGKILL",
			});
		});
	});
}
