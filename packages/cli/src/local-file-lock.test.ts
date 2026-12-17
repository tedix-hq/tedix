import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { fork, type ChildProcess } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginFileLock, withFileLock } from "./local-file-lock";

// Each child imports only the primitive, with no CLI setup or credential access.
const childSource = `
import { beginFileLock, withFileLock } from ${JSON.stringify(new URL("./local-file-lock.ts", import.meta.url).pathname)};
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const directory = process.argv[2];
const counter = process.argv[3];
const acknowledgments = new Map();
let serial = 0;
let lock;
const lifetime = setTimeout(() => process.exit(2), 20_000);
const observe = (event) => new Promise((resolve) => {
	const sequence = ++serial;
	acknowledgments.set(sequence, resolve);
	process.send({ event, sequence });
});
process.on("message", async (message) => {
	if (message.ack !== undefined) {
		acknowledgments.get(message.ack)?.();
		acknowledgments.delete(message.ack);
		return;
	}
	try {
		let value;
		switch (message.command) {
			case "ping": value = process.pid; break;
			case "begin":
				lock = beginFileLock(directory);
				value = readdirSync(directory).find((name) => name.startsWith(process.pid + "-"));
				break;
			case "ready": value = lock.ready(); break;
			case "release": lock.release(); break;
			case "peer":
				writeFileSync(join(directory, message.name), JSON.stringify({ pid: process.pid, ticket: message.ticket }));
				break;
			case "run":
				for (let round = 0; round < message.rounds; round++) {
					if (round > 0) lock = beginFileLock(directory);
					try {
						while (!lock.ready()) await new Promise((resolve) => setTimeout(resolve, 1));
						await observe("enter");
						const value = Number(readFileSync(counter, "utf8"));
						await new Promise((resolve) => setImmediate(resolve));
						writeFileSync(counter, String(value + 1));
						await observe("leave");
					} finally { lock.release(); }
				}
				break;
			default: throw new Error("Unknown fixture command");
		}
		process.send({ id: message.id, value });
	} catch (error) {
		process.send({ id: message.id, error: String(error) });
	}
});
process.on("disconnect", () => { clearTimeout(lifetime); process.exit(0); });
`;

interface Message {
	id?: number;
	value?: unknown;
	error?: string;
	event?: "enter" | "leave";
	sequence?: number;
}

const fixtures: Array<{ directory: string; children: ChildProcess[] }> = [];

afterEach(async () => {
	for (const { directory, children } of fixtures.splice(0)) {
		await Promise.all(
			children.map(async (child) => {
				if (child.exitCode !== null || child.signalCode !== null) return;
				const exited = new Promise<void>((resolve) =>
					child.once("exit", () => resolve()),
				);
				child.kill("SIGKILL");
				await exited;
			}),
		);
		rmSync(directory, { recursive: true, force: true });
	}
});

function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "tedix-file-lock-test-"));
	const locks = join(directory, "locks");
	const counter = join(directory, "counter");
	const script = join(directory, "contender.ts");
	const children: ChildProcess[] = [];
	fixtures.push({ directory, children });
	mkdirSync(locks);
	writeFileSync(counter, "0");
	writeFileSync(script, childSource);
	const observed = { inside: 0, peak: 0, entries: 0, overlaps: 0 };
	return {
		locks,
		counter,
		observed,
		child() {
			const child = fork(script, [locks, counter], {
				execPath: process.execPath,
				execArgv: [],
				cwd: directory,
				env: {
					PATH: process.env.PATH,
					HOME: directory,
					TEDIX_CONFIG_DIR: directory,
				},
				stdio: ["ignore", "ignore", "inherit", "ipc"],
			});
			children.push(child);
			let serial = 0;
			const pending = new Map<
				number,
				{ resolve: (value: unknown) => void; reject: (error: Error) => void }
			>();
			child.on("message", (raw) => {
				const message = raw as Message;
				if (message.event) {
					if (message.event === "enter") {
						observed.inside++;
						observed.entries++;
						observed.peak = Math.max(observed.peak, observed.inside);
						if (observed.inside > 1) observed.overlaps++;
					} else observed.inside--;
					// Acknowledge leave before the child releases: cross-process IPC
					// delivery order cannot manufacture an apparent overlap.
					child.send({ ack: message.sequence });
				} else if (message.id !== undefined) {
					const request = pending.get(message.id);
					pending.delete(message.id);
					if (message.error) request?.reject(new Error(message.error));
					else request?.resolve(message.value);
				}
			});
			const fail = (error: Error) => {
				for (const request of pending.values()) request.reject(error);
				pending.clear();
			};
			child.on("error", fail);
			child.on("exit", (code, signal) =>
				fail(new Error(`Fixture exited: ${code}/${signal}`)),
			);
			return {
				process: child,
				async call(
					command: string,
					args: Record<string, unknown> = {},
				): Promise<unknown> {
					const id = ++serial;
					let timer: ReturnType<typeof setTimeout> | undefined;
					try {
						return await new Promise((resolve, reject) => {
							pending.set(id, { resolve, reject });
							timer = setTimeout(() => {
								pending.delete(id);
								reject(new Error(`Fixture command timed out: ${command}`));
							}, 10_000);
							child.send({ id, command, ...args }, (error) => {
								if (error) {
									pending.delete(id);
									reject(error);
								}
							});
						});
					} finally {
						clearTimeout(timer);
					}
				},
			};
		},
	};
}

describe("local file-lock bakery protocol", () => {
	test("simultaneous processes exclude each other", async () => {
		const f = fixture();
		const children = Array.from({ length: 4 }, () => f.child());
		// Start acquisition only after every child acknowledges the IPC barrier.
		await Promise.all(children.map((child) => child.call("ping")));
		const names = await Promise.all(
			children.map((child) => child.call("begin")),
		);
		expect(new Set(names).size).toBe(4);
		expect(readdirSync(f.locks)).toHaveLength(4);
		const ready = await Promise.all(
			children.map((child) => child.call("ready")),
		);
		expect(ready.filter(Boolean)).toHaveLength(1);
		await Promise.all(
			children.map((child) => child.call("run", { rounds: 6 })),
		);
		expect(f.observed).toEqual({
			inside: 0,
			peak: 1,
			entries: 24,
			overlaps: 0,
		});
		expect(readFileSync(f.counter, "utf8")).toBe("24");
		expect(readdirSync(f.locks)).toEqual([]);
	}, 20_000);

	test("an old releaser cannot remove a successor process claim", async () => {
		const f = fixture();
		const old = f.child();
		await old.call("begin");
		await old.call("release");
		expect(await old.call("ready")).toBe(false);
		expect(readdirSync(f.locks)).toEqual([]);
		const successor = f.child();
		const name = (await successor.call("begin")) as string;
		const claim = readFileSync(join(f.locks, name), "utf8");
		await old.call("release");
		await old.call("release");
		expect(readFileSync(join(f.locks, name), "utf8")).toBe(claim);
		expect(await successor.call("ready")).toBe(true);
		const waiter = beginFileLock(f.locks);
		try {
			expect(waiter.ready()).toBe(false);
		} finally {
			waiter.release();
		}
		await successor.call("release");
		expect(readdirSync(f.locks)).toEqual([]);
	}, 20_000);

	test("the async lock recreates a folder removed between mkdir and its first claim", async () => {
		const locks = join(mkdtempSync(join(tmpdir(), "tedix-lock-")), "locks");
		const realMkdir = fsPromises.mkdir;
		let removed = false;
		const mkdirSpy = spyOn(fsPromises, "mkdir").mockImplementation((async (
			...args: Parameters<typeof realMkdir>
		) => {
			const result = await realMkdir(...args);
			if (!removed) {
				removed = true;
				rmSync(locks, { recursive: true });
			}
			return result;
		}) as typeof realMkdir);
		try {
			expect(await withFileLock(locks, async () => "done")).toBe("done");
		} finally {
			mkdirSpy.mockRestore();
			rmSync(join(locks, ".."), { recursive: true, force: true });
		}
		expect(removed).toBe(true);
	});
});
