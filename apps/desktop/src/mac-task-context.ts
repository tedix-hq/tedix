import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ScreenEvidence } from "@tedix/api-contract/utils/mac-control";

type Entry = ScreenEvidence;
const FRAME_BYTES = 250_000;
const STORE_BYTES = 16 * 1024 * 1024;
const WINDOW_BYTES = 750_000;
const WINDOW_ENTRIES = 18;

/** The hot context and its encrypted spill files belong to one task/window. */
export function macTaskContext(directory?: string) {
	const started = performance.now();
	const time = () => Math.max(0, Math.floor(performance.now() - started));
	const key = randomBytes(32);
	const entries: Entry[] = [];
	const archived: {
		file: string;
		at: number;
		bytes: number;
		kind: Entry["kind"];
	}[] = [];
	let bytes = 0;
	let compacted = 0;
	let closed = false;
	let lastFrame: string | undefined;
	let serial = 0;

	function spill(entry: Entry) {
		if (!directory) return;
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", key, iv);
		const body = Buffer.concat([
			iv,
			cipher.update(JSON.stringify(entry)),
			cipher.final(),
			cipher.getAuthTag(),
		]);
		const file = join(directory, `${serial++}.frame`);
		try {
			while (bytes + body.length > STORE_BYTES && archived.length) {
				const oldest = archived[0]!;
				rmSync(oldest.file, { force: true });
				archived.shift();
				bytes -= oldest.bytes;
			}
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			writeFileSync(file, body, { mode: 0o600, flag: "wx" });
			bytes += body.length;
			archived.push({
				file,
				at: entry.at,
				bytes: body.length,
				kind: entry.kind,
			});
		} catch {
			// Local storage is optional to the controller; a failed write buys no recall.
			try {
				rmSync(file, { force: true });
			} catch {
				// The session cleanup will try again.
			}
		}
	}

	function append(entry: Entry) {
		entries.push(entry);
		let size = entries.reduce(
			(total, item) =>
				total + (item.frame?.length ?? 0) + (item.text?.length ?? 0),
			0,
		);
		while (entries.length > WINDOW_ENTRIES || size > WINDOW_BYTES) {
			const oldest = entries.shift()!;
			size -= (oldest.frame?.length ?? 0) + (oldest.text?.length ?? 0);
			spill(oldest);
			compacted++;
		}
	}

	return {
		record(kind: "result" | "plan", text: string) {
			if (!closed && text.trim())
				append({ kind, text: text.slice(0, 1500), at: time() });
		},
		observe(frame: string | undefined) {
			if (closed || !frame || frame.length > FRAME_BYTES || frame === lastFrame)
				return;
			lastFrame = frame;
			append({ kind: "frame", frame, at: time() });
		},
		snapshot(current: string) {
			const oldest = archived[0];
			return {
				at: time(),
				compacted,
				entries: entries.filter((entry) => entry.frame !== current),
				recallRange: oldest
					? { from: oldest.at, to: archived.at(-1)!.at }
					: undefined,
			};
		},
		recall(from: number, to: number) {
			if (
				closed ||
				!Number.isInteger(from) ||
				!Number.isInteger(to) ||
				from < 0 ||
				to < from
			)
				return [];
			const matching = archived.filter(({ at }) => at >= from && at <= to);
			const pictures = matching
				.filter(({ kind }) => kind === "frame")
				.slice(-2);
			const events = matching
				.filter(({ kind }) => kind !== "frame")
				.slice(-(3 - pictures.length));
			return [...pictures, ...events]
				.sort((a, b) => a.at - b.at)
				.flatMap(({ file }) => {
					try {
						const body = readFileSync(file);
						const decipher = createDecipheriv(
							"aes-256-gcm",
							key,
							body.subarray(0, 12),
						);
						decipher.setAuthTag(body.subarray(-16));
						const plain = Buffer.concat([
							decipher.update(body.subarray(12, -16)),
							decipher.final(),
						]);
						return [JSON.parse(plain.toString()) as Entry];
					} catch {
						return [];
					}
				});
		},
		clear() {
			closed = true;
			key.fill(0);
			lastFrame = undefined;
			entries.length = archived.length = 0;
			if (directory) clearMacTaskStore(directory);
		},
	};
}

export function clearMacTaskStore(directory: string) {
	try {
		rmSync(directory, { recursive: true, force: true });
	} catch {
		// The key was destroyed; startup will retry removing the ciphertext.
	}
}

export type MacTaskContext = ReturnType<typeof macTaskContext>;
