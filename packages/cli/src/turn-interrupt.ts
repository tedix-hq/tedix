import { createInterface } from "node:readline/promises";
import { errorText } from "./format-trace-inspect";
import type { TedixHomeClient } from "./home-client";
import { classifyInterrupt } from "./interrupt";

/**
 * P4: install a SIGINT handler for the duration of a running turn.
 *
 * First Ctrl-C prints a one-line prompt and reads a single keypress:
 *   [c]ancel / [s]teer / [w]ait
 * Second Ctrl-C while the prompt is open, or within 1 500 ms of the first
 * SIGINT, calls ac.abort() (hard abort).
 *
 * TTY-only. Non-TTY (piped, --json, --no-poll) is a no-op (returns a noop
 * restore function) so the outer onSignal handler remains in control.
 */
export function installTurnInterruptHandler(
	client: TedixHomeClient,
	homeRunId: string,
	ac: AbortController,
): () => void {
	if (!process.stdout.isTTY || !process.stdin.isTTY) return () => {};

	let lastPressTime = 0;
	let closePrompt: (() => void) | undefined;
	const abort = () => {
		process.stdout.write("\nAborting...\n");
		ac.abort();
	};

	const handler = () => {
		const now = Date.now();
		const secondPress = now - lastPressTime < 1_500;
		lastPressTime = now;

		const action = classifyInterrupt({
			isTty: true,
			turnRunning: true,
			secondPressWithinWindow: secondPress,
			hasText: false,
		});

		if (action === "abort" || closePrompt) {
			abort();
			return;
		}

		// action === 'prompt': show inline choice, read one raw keypress.
		process.stdout.write("\n[c]ancel / [s]teer / [w]ait: ");

		// Switch stdin to raw mode briefly so we can read a single character.
		const wasRaw = process.stdin.isRaw ?? false;
		const wasFlowing = process.stdin.readableFlowing;
		try {
			process.stdin.setRawMode(true);
		} catch {
			// Not a real TTY after all — bail out to keep waiting.
			process.stdout.write("\n");
			return;
		}
		const onKey = (chunk: Buffer) => {
			closePrompt?.();
			const key = chunk.toString("utf8").toLowerCase().trim();
			if (key === "\x03") {
				abort();
				return;
			}
			process.stdout.write("\n");

			if (key === "c") {
				client
					.cancelHomeRun({ homeRunId, reason: "canceled from tedix-cli" })
					.then(() => {
						process.stdout.write("Cancel requested.\n");
					})
					.catch((err: unknown) => {
						process.stderr.write(`cancel failed: ${errorText(err)}\n`);
					});
			} else if (key === "s") {
				// Read a full steer line with a temporary readline question.
				process.stdout.write("Steer: ");
				const steerRl = createInterface({
					input: process.stdin,
					output: process.stdout,
				});
				steerRl
					.question("")
					.then((instruction: string) => {
						steerRl.close();
						const trimmed = instruction.trim();
						if (trimmed) {
							client
								.steerHomeRun({ homeRunId, instruction: trimmed })
								.then(() => {
									process.stdout.write("Steer sent.\n");
								})
								.catch((err: unknown) => {
									process.stderr.write(`steer failed: ${errorText(err)}\n`);
								});
						}
					})
					.catch(() => {
						steerRl.close();
					});
			}
			// 'w', Esc (\x1b), or anything else → keep waiting (no-op).
		};

		closePrompt = () => {
			closePrompt = undefined;
			process.stdin.removeListener("data", onKey);
			if (!wasFlowing) process.stdin.pause();
			try {
				process.stdin.setRawMode(wasRaw);
			} catch {
				// ignore
			}
		};
		process.stdin.once("data", onKey);
		process.stdin.resume();
	};

	process.on("SIGINT", handler);
	return () => {
		process.off("SIGINT", handler);
		closePrompt?.();
	};
}
