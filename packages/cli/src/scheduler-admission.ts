import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { freemem, homedir, userInfo } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import * as z from "zod";
import { statfsFreeBytes } from "./lane-retention-disk";
import { withFileLockSync } from "./local-file-lock";

const Settings = z.object({
	maxRuns: z.number().int().positive().default(10),
	minAvailableMemoryBytes: z
		.number()
		.int()
		.positive()
		.default(5 * 1024 ** 3),
	minAvailableDiskBytes: z.number().int().positive().default(100_000_000_000),
});
const State = z.object({
	roots: z.array(z.string()),
	receipts: z.array(z.string()).default([]),
	scannedAt: z.number().default(0),
	reservations: z.record(
		z.string(),
		z.object({
			pid: z.number().int().positive(),
			receipt: z.string(),
			token: z.string(),
			receiptSeen: z.boolean().optional(),
			executor: z.string().optional(),
		}),
	),
});

export interface MachineMemory {
	availableBytes: number;
	pressure: "normal" | "warning" | "critical";
}
export interface MachineAdmissionStatus {
	count: number | null;
	cap: number | null;
	holdReason: string | null;
	availableMemoryBytes?: number;
	minAvailableMemoryBytes?: number;
	memoryPressure?: MachineMemory["pressure"];
	availableDiskBytes?: number;
	minAvailableDiskBytes?: number;
}

export interface MachineRunReservation {
	status: MachineAdmissionStatus;
	token: string;
	claimExecutor: (executor: string, cap: number) => string | null;
	release: () => void;
}

/** macOS free pages alone exclude reclaimable inactive and speculative pages. */
export function readMachineMemory(): MachineMemory {
	if (process.platform !== "darwin")
		return { availableBytes: freemem(), pressure: "normal" };
	const run = (command: string, args: string[]) =>
		execFileSync(command, args, { encoding: "utf8", timeout: 2000 });
	const pressure = Number(
		run("/usr/sbin/sysctl", [
			"-n",
			"kern.memorystatus_vm_pressure_level",
		]).trim(),
	);
	const stats = run("/usr/bin/vm_stat", []);
	const pageSize = Number(stats.match(/page size of (\d+) bytes/)?.[1]);
	const pages = ["free", "inactive", "speculative"].map((name) =>
		Number(stats.match(new RegExp(`Pages ${name}:\\s+(\\d+)`))?.[1]),
	);
	if (
		![1, 2, 4].includes(pressure) ||
		!pageSize ||
		pages.some((n) => !Number.isFinite(n))
	)
		throw new Error("Could not read macOS memory pressure and available pages");
	return {
		availableBytes: pages.reduce((a, b) => a + b, 0) * pageSize,
		pressure:
			pressure === 1 ? "normal" : pressure === 2 ? "warning" : "critical",
	};
}

function alive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}
function readJson(path: string, fallback: unknown): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
		throw error;
	}
}
function readReceipt(path: string) {
	const row = readJson(path, null) as {
		phase?: string;
		attemptId?: string;
		pid?: number;
		machineReservation?: string;
		routing?: { executor?: string };
		session?: string;
	} | null;
	const terminal = ["settled", "failed", "deferred"].includes(row?.phase ?? "");
	const liveProcess = !terminal && !!row?.pid && alive(row.pid);
	const liveAttempt =
		!!row?.attemptId &&
		["admitted", "running", "settling"].includes(row.phase ?? "");
	return { row, liveProcess, liveAttempt };
}
function names(path: string, directoriesOnly = false) {
	try {
		return readdirSync(path, { withFileTypes: true })
			.filter((entry) => !directoriesOnly || entry.isDirectory())
			.map((entry) => entry.name);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

function readAvailableDisk(path: string): number {
	try {
		return statfsFreeBytes(path);
	} catch (error) {
		// A new runner may not have a dispatchers directory yet.
		const parent = dirname(path);
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path)
			throw error;
		return readAvailableDisk(parent);
	}
}

function canonicalPath(path: string, links = 0): string {
	try {
		return realpathSync.native(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		if (dirname(path) === path) throw error;
	}

	const parent = canonicalPath(dirname(path), links);
	const entry = join(parent, basename(path));
	let link: string;
	try {
		link = readlinkSync(entry);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EINVAL" || code === "ENOENT") return entry;
		throw error;
	}
	// realpath reports ENOENT for a dangling link as well as a missing entry.
	// Resolve the link itself so the check also covers paths created later.
	if (links >= 40) throw new Error("Too many machine admission symlinks");
	return canonicalPath(
		isAbsolute(link) ? link : `${parent}${sep}${link}`,
		links + 1,
	);
}

function isolatedTestPath(liveDirectory: string) {
	const stores = [
		...new Set([
			liveDirectory,
			join(userInfo().homedir, ".tedix", "machine-admission"),
		]),
	].map((path) => canonicalPath(path));
	return (path: string) => {
		const target = canonicalPath(
			isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`,
		);
		for (const store of stores) {
			const distance = relative(store, target);
			if (
				distance !== ".." &&
				!distance.startsWith(`..${sep}`) &&
				!isAbsolute(distance)
			)
				throw new Error("Machine admission tests cannot use the live store");
		}
		return target;
	};
}

/** One store per OS account outside tests, independent of workspace, repo and TEDIX_CONFIG_DIR. */
export function machineAdmission(
	options: {
		directory?: string;
		configRoot?: string;
		memory?: () => MachineMemory;
		freeDiskBytes?: () => number;
	} = {},
) {
	const home = join(homedir(), ".tedix");
	const liveDirectory = join(home, "machine-admission");
	const testDirectory = process.env.TEDIX_TEST_MACHINE_ADMISSION_DIR;
	// Bun defaults NODE_ENV to test. Its test entry point also identifies a
	// direct invocation that skips the preload with NODE_ENV already set.
	const testing =
		testDirectory !== undefined ||
		process.env.NODE_ENV === "test" ||
		/[._](?:test|spec)\.[cm]?[jt]sx?$/.test(process.argv[1] ?? "");
	const requestedDirectory =
		options.directory ?? (testing ? testDirectory : liveDirectory);
	if (!requestedDirectory)
		throw new Error("Machine admission tests require an isolated store");
	const checkPath = testing
		? isolatedTestPath(liveDirectory)
		: (path: string) => path;
	const directory = checkPath(requestedDirectory);
	const configRoot =
		options.configRoot ??
		process.env.TEDIX_CONFIG_DIR ??
		(testing ? join(directory, "config") : home);
	const memory = options.memory ?? readMachineMemory;
	const lockPath = join(directory, "lock");
	const settingsPath = join(directory, "settings.json");
	const statePath = join(directory, "state.json");
	const tempStatePath = `${statePath}.tmp`;
	const checkStore = () => {
		if (!testing) return;
		const lockDirectory = checkPath(lockPath);
		checkPath(settingsPath);
		checkPath(statePath);
		checkPath(tempStatePath);
		for (const claim of names(lockDirectory)) {
			if (claim.endsWith(".json")) checkPath(join(lockDirectory, claim));
		}
	};
	checkStore();
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const lock = <T>(operation: () => T) =>
		withFileLockSync(lockPath, operation, "machine admission");
	/** Reservations this process released but could not yet remove from the store. */
	const letGo = new Set<string>();
	const save = (state: z.infer<typeof State>) => {
		writeFileSync(tempStatePath, JSON.stringify(state), { mode: 0o600 });
		renameSync(tempStatePath, statePath);
	};
	const readState = () =>
		State.parse(readJson(statePath, { roots: [], reservations: {} }));
	const configPath = resolve(configRoot);
	const freeDiskBytes =
		options.freeDiskBytes ??
		(() => readAvailableDisk(join(configPath, "dispatchers")));
	const discover = () => {
		const { roots, scannedAt } = readState();
		const startedAt = Date.now();
		if (roots.includes(configPath) && startedAt - scannedAt < 30_000) return;
		const scannedRoots = new Set([...roots, configPath]);
		const receipts: string[] = [];
		// Legacy receipts can number in the thousands. Only carry potentially
		// live receipts into the lock, where their current state is checked again.
		for (const root of scannedRoots) {
			const dispatchers = join(root, "dispatchers");
			for (const lane of names(checkPath(dispatchers), true)) {
				const folder = join(dispatchers, lane);
				for (const name of names(checkPath(folder))) {
					if (!/^[\da-f-]{36}-\d+\.json$/i.test(name)) continue;
					const path = join(folder, name);
					const { liveProcess, liveAttempt } = readReceipt(checkPath(path));
					if (liveProcess || liveAttempt) receipts.push(path);
				}
			}
		}
		return { scannedRoots, startedAt, receipts };
	};
	const inspect = (
		sample: MachineMemory,
		availableDiskBytes: number,
		discovery: ReturnType<typeof discover>,
		reservedReceipt?: string,
	) => {
		const settings = Settings.parse(readJson(settingsPath, {}));
		const state = readState();
		if (!state.roots.includes(configPath)) state.roots.push(configPath);
		const candidates = new Set(state.receipts);
		if (discovery) {
			for (const path of discovery.receipts) candidates.add(path);
			// A concurrent writer may have registered another root while we scanned.
			if (state.roots.every((root) => discovery.scannedRoots.has(root)))
				state.scannedAt = Math.max(state.scannedAt, discovery.startedAt);
		}
		const reservations = new Map(
			Object.entries(state.reservations).map(([key, reservation]) => [
				reservation.receipt,
				{ key, reservation },
			]),
		);
		for (const path of reservations.keys()) candidates.add(path);
		const active = new Map<string, string | undefined>();
		for (const path of candidates) {
			const { row, liveProcess, liveAttempt } = readReceipt(checkPath(path));
			const executor = row?.routing?.executor ?? row?.session?.split(":")[0];
			if (liveProcess || liveAttempt) active.set(path, executor);

			const held = reservations.get(path);
			if (!held) continue;
			const { key, reservation } = held;
			if (row?.machineReservation === reservation.token)
				reservation.receiptSeen = true;
			// A retry owns the slot before writing its first receipt. The old
			// terminal receipt cannot release the new reservation.
			if (
				alive(reservation.pid) &&
				!letGo.has(reservation.token) &&
				(reservation.receiptSeen === false ||
					row?.phase === "preparing" ||
					liveProcess ||
					liveAttempt)
			)
				active.set(path, reservation.executor ?? active.get(path));
			else delete state.reservations[key];
		}
		state.receipts = [...active.keys()];
		const floorGiB = (settings.minAvailableMemoryBytes / 1024 ** 3).toFixed(1);
		const freeGiB = (sample.availableBytes / 1024 ** 3).toFixed(1);
		const diskFloorGB = settings.minAvailableDiskBytes / 1e9;
		const freeDiskGB = (availableDiskBytes / 1e9).toFixed(1);
		const holdReason =
			availableDiskBytes < settings.minAvailableDiskBytes
				? `Free disk space ${freeDiskGB} GB is below the ${diskFloorGB} GB floor; new runs are held`
				: sample.availableBytes < settings.minAvailableMemoryBytes
					? `Free RAM ${freeGiB} GiB is below the ${floorGiB} GiB floor; new runs are held`
					: sample.pressure === "critical"
						? `macOS memory pressure is critical (free RAM ${freeGiB} GiB, floor ${floorGiB} GiB); new runs are held`
						: active.size >=
							  settings.maxRuns + (active.has(reservedReceipt ?? "") ? 1 : 0)
							? `Machine run cap reached (${active.size}/${settings.maxRuns}); new runs are held`
							: null;
		return {
			state,
			active,
			status: {
				count: active.size,
				cap: settings.maxRuns,
				holdReason,
				availableMemoryBytes: sample.availableBytes,
				minAvailableMemoryBytes: settings.minAvailableMemoryBytes,
				memoryPressure: sample.pressure,
				availableDiskBytes,
				minAvailableDiskBytes: settings.minAvailableDiskBytes,
			} satisfies MachineAdmissionStatus,
		};
	};
	const inspectLocked = <T>(
		reservedReceipt: string | undefined,
		operation: (result: ReturnType<typeof inspect>) => T,
	) => {
		const discovery = discover();
		const sample = memory();
		const availableDiskBytes = freeDiskBytes();
		return lock(() =>
			operation(
				inspect(sample, availableDiskBytes, discovery, reservedReceipt),
			),
		);
	};
	const unavailable = (error: unknown): MachineAdmissionStatus => ({
		count: null,
		cap: null,
		holdReason: `Machine admission check failed; new runs are held: ${String(error)}`,
	});
	return {
		status(reservedReceipt?: string): MachineAdmissionStatus {
			checkStore();
			try {
				return inspectLocked(reservedReceipt, (result) => {
					save(result.state);
					return result.status;
				});
			} catch (error) {
				return unavailable(error);
			}
		},
		reserve(
			receipt: string,
			continuing = false,
		):
			| MachineRunReservation
			| {
					status: MachineAdmissionStatus;
					token?: never;
					claimExecutor?: never;
					release?: never;
			  } {
			checkStore();
			checkPath(receipt);
			try {
				return inspectLocked(undefined, ({ state, active, status }) => {
					receipt = resolve(receipt);
					if (status.holdReason && !(continuing && active.has(receipt))) {
						save(state);
						return { status };
					}
					const key = createHash("sha256").update(receipt).digest("hex");
					if (state.reservations[key] && !continuing) {
						save(state);
						return {
							status: {
								...status,
								holdReason: "This Work already has a machine reservation",
							},
						};
					}
					const token = randomUUID();
					state.reservations[key] = {
						receipt,
						pid: process.pid,
						token,
						receiptSeen: false,
					};
					if (!state.receipts.includes(receipt)) state.receipts.push(receipt);
					save(state);
					return {
						token,
						status: {
							...status,
							count: active.size + (active.has(receipt) ? 0 : 1),
						},
						claimExecutor: (executor, cap) => {
							try {
								checkStore();
								return inspectLocked(receipt, ({ state, active, status }) => {
									if (status.holdReason) return status.holdReason;
									const reservation = state.reservations[key];
									if (reservation?.token !== token)
										throw new Error(
											"Machine reservation was lost during routing",
										);
									active.delete(receipt);
									const count = [...active.values()].filter(
										(running) => running === executor,
									).length;
									if (count >= cap)
										return `${executor} run cap reached (${count}/${cap}); new runs are held`;
									reservation.executor = executor;
									save(state);
									return null;
								});
							} catch (error) {
								return unavailable(error).holdReason;
							}
						},
						release: () => {
							letGo.add(token);
							const remove = (tries: number) => {
								checkStore();
								try {
									lock(() => {
										const current = readState();
										if (current.reservations[key]?.token === token) {
											delete current.reservations[key];
											save(current);
										}
									});
									letGo.delete(token);
								} catch {
									// A busy lock must not fail the run that just ended; try again.
									if (tries > 0)
										setTimeout(() => remove(tries - 1), 5_000).unref?.();
								}
							};
							remove(60);
						},
					};
				});
			} catch (error) {
				return { status: unavailable(error) };
			}
		},
	};
}
