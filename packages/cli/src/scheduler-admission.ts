import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	openSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { dlopen, FFIType } from "bun:ffi";
import * as z from "zod";
import { withFileLockSync } from "./local-file-lock";
import { type MachineMemory, readMachineMemory } from "./machine-memory";
import {
	checkMachineAdmission,
	MACHINE_RUN_CAP_REACHED,
	machineAdmissionSettings,
	type MachineAdmissionStatus,
	memoryHoldReason,
	PREPARING_ELSEWHERE,
	readAvailableDisk,
} from "./scheduler-admission-checks";
import { receiptIndex, refreshReceiptIndex } from "./receipt-index";
import {
	alive,
	readJson,
	readReceipt,
	slotUse,
} from "./scheduler-admission-receipts";
import { sharedAccountCapReason } from "./scheduler-shared-accounts";
import {
	type PreemptionRequest,
	Preemptions,
	preemptionHolds,
	requestPause,
} from "./scheduler-preemption";
import {
	endResumeTurn,
	setAsideResumes,
	newWorkHold,
	RESUME_STEP_MS,
	resumeProgress,
	resumeStepFor,
	Resumes,
	resumeTurn,
	takeResumeStep,
} from "./scheduler-resume-step";

const LOCK_EXCLUSIVE_NONBLOCKING = 2 | 4; // LOCK_EX | LOCK_NB on macOS and Linux
const lockSymbols = {
	flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
} as const;
let machineLockLibrary:
	| ReturnType<typeof dlopen<typeof lockSymbols>>
	| undefined;

const RECEIPT_NAME = /^[\da-f-]{36}-\d+\.json$/i;
/** The Work a receipt belongs to, whichever runner and revision wrote it. */
const receiptWork = (path: string) =>
	RECEIPT_NAME.test(basename(path)) ? basename(path).slice(0, 36) : undefined;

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
			sharedAccountSlot: z.string().optional(),
		}),
	),
	preemptions: Preemptions,
	resumes: Resumes,
});

export interface MachineRunReservation {
	status: MachineAdmissionStatus;
	token: string;
	claimExecutor: (
		executor: string,
		cap: number | undefined,
		shared?: { key: string; name: string; cap: number },
	) => string | null;
	release: () => void;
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
		/**
		 * Find unregistered runs in the background instead of reading every
		 * receipt before answering. For runners and the supervisor, whose event
		 * loops must stay free. A one-shot command leaves it unset.
		 */
		background?: boolean;
		/** The pause between two interrupted runs coming back. */
		resumeStepMs?: number;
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
	const resumeStepMs = options.resumeStepMs ?? RESUME_STEP_MS;
	const lockPath = join(directory, "lock");
	const statePath = join(directory, "state.json");
	const tempStatePath = `${statePath}.tmp`;
	const checkStore = () => {
		if (!testing) return;
		const lockDirectory = checkPath(lockPath);
		checkPath(statePath);
		checkPath(tempStatePath);
		for (const claim of names(lockDirectory)) {
			if (claim.endsWith(".json")) checkPath(join(lockDirectory, claim));
		}
	};
	checkStore();
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const lock = <T>(operation: () => T): T => {
		machineLockLibrary ??= dlopen(
			process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6",
			lockSymbols,
		);
		// Lock the store directory itself: its inode stays put when state.json
		// is replaced. A directory scan can miss claims, so it cannot enforce
		// mutual exclusion between upgraded runners.
		const fd = openSync(directory, "r");
		try {
			const deadline = performance.now() + 10_000;
			const sleeper = new Int32Array(new SharedArrayBuffer(4));
			while (
				machineLockLibrary.symbols.flock(fd, LOCK_EXCLUSIVE_NONBLOCKING) !== 0
			) {
				if (performance.now() >= deadline)
					throw new Error(
						"Timed out waiting for machine admission lock; retry the command.",
					);
				Atomics.wait(sleeper, 0, 0, 0.1);
			}
			// Still advertise a claim to runners that have not upgraded yet.
			return withFileLockSync(lockPath, operation, "machine admission");
		} finally {
			closeSync(fd);
		}
	};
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
	/**
	 * The last complete background read, or nothing when the store already
	 * holds a newer one. Every run a current runner starts is registered by its
	 * reservation, so only runs from another root or an old CLI wait for this.
	 */
	const discoverInBackground = (roots: string[], scannedAt: number) => {
		const scannedRoots = new Set(roots);
		const indexes = [...scannedRoots].map((root) => {
			const dispatchers = checkPath(join(root, "dispatchers"));
			void refreshReceiptIndex(dispatchers);
			return receiptIndex(dispatchers);
		});
		const startedAt = Math.min(
			...indexes.map((index) => index?.startedAt ?? 0),
		);
		if (startedAt <= scannedAt) return;
		const receipts: string[] = [];
		for (const { directory, receipts: known } of indexes.flatMap(
			(index) => index?.directories ?? [],
		))
			for (const [name, { receipt }] of known) {
				if (!RECEIPT_NAME.test(name)) continue;
				// An unreadable receipt is read again under the lock, which
				// holds new runs until it is repaired.
				const use = receipt && slotUse(receipt);
				if (!use || use.liveProcess || use.liveAttempt)
					receipts.push(join(directory, name));
			}
		return { scannedRoots, startedAt, receipts };
	};
	const discover = () => {
		const { roots, scannedAt } = readState();
		const startedAt = Date.now();
		if (roots.includes(configPath) && startedAt - scannedAt < 30_000) return;
		// A root nobody has read yet can hold runs the store has never seen.
		if (options.background && roots.includes(configPath))
			return discoverInBackground(roots, scannedAt);
		const scannedRoots = new Set([...roots, configPath]);
		const receipts: string[] = [];
		// Legacy receipts can number in the thousands. Only carry potentially
		// live receipts into the lock, where their current state is checked again.
		for (const root of scannedRoots) {
			const dispatchers = join(root, "dispatchers");
			for (const lane of names(checkPath(dispatchers), true)) {
				const folder = join(dispatchers, lane);
				for (const name of names(checkPath(folder))) {
					if (!RECEIPT_NAME.test(name)) continue;
					const path = join(folder, name);
					const { liveProcess, liveAttempt } = readReceipt(checkPath(path));
					if (liveProcess || liveAttempt) receipts.push(path);
				}
			}
		}
		return { scannedRoots, startedAt, receipts };
	};
	const inspectOccupancy = (discovery: ReturnType<typeof discover>) => {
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
		const sharedAccounts = new Map<string, string>();
		const preparing: string[] = [];
		for (const path of candidates) {
			const { row, liveProcess, liveAttempt, unsettledAttempt } = readReceipt(
				checkPath(path),
			);
			const executor = row?.routing?.executor ?? row?.session?.split(":")[0];
			if (liveProcess || liveAttempt) active.set(path, executor);
			if ((liveProcess || liveAttempt) && row?.sharedAccountSlot)
				sharedAccounts.set(path, row.sharedAccountSlot);

			const held = reservations.get(path);
			if (!held) continue;
			const { key, reservation } = held;
			if (row?.machineReservation === reservation.token)
				reservation.receiptSeen = true;
			// A retry owns the slot before writing its first receipt. The old
			// terminal receipt cannot release the new reservation.
			// A live runner also keeps its slot while settling after its child exits.
			if (
				alive(reservation.pid) &&
				!letGo.has(reservation.token) &&
				(reservation.receiptSeen === false ||
					row?.phase === "preparing" ||
					liveProcess ||
					unsettledAttempt)
			) {
				if (!reservation.receiptSeen || row?.phase === "preparing")
					preparing.push(path);
				active.set(
					path,
					reservation.executor ??
						(unsettledAttempt ? executor : active.get(path)),
				);
				const slot =
					reservation.sharedAccountSlot ??
					(unsettledAttempt ? row?.sharedAccountSlot : undefined);
				if (slot) sharedAccounts.set(path, slot);
			} else delete state.reservations[key];
		}
		state.receipts = [...active.keys()];
		return { state, active, sharedAccounts, preparing };
	};
	const inspect = (
		sample: MachineMemory,
		availableDiskBytes: number,
		discovery: ReturnType<typeof discover>,
		reservedReceipt?: string,
		/** The receipt being reserved; a slot kept for it does not hold it. */
		holder = reservedReceipt,
	) => {
		const settings = machineAdmissionSettings(directory);
		const { state, active, sharedAccounts, preparing } =
			inspectOccupancy(discovery);
		const held = preemptionHolds(state.preemptions, active, holder);
		const row = holder ? readReceipt(holder).row : null;
		return {
			state,
			active,
			sharedAccounts,
			preparing,
			memoryHold: memoryHoldReason(settings, sample),
			stepMs: resumeStepFor(
				resumeStepMs,
				sample.availableBytes,
				settings.minAvailableMemoryBytes,
			),
			status: checkMachineAdmission(settings, sample, availableDiskBytes, {
				count: active.size,
				held,
				alreadyReserved: active.has(reservedReceipt ?? ""),
				preparing: preparing.length,
				// A checkout a later turn still works in, not left for a new one.
				alreadyRunning: !!row?.liveCheckouts?.some(
					(live) => live.repo === row.repo && !live.retryRepo,
				),
			}),
		};
	};
	const inspectLocked = <T>(
		reservedReceipt: string | undefined,
		operation: (result: ReturnType<typeof inspect>) => T,
		holder = reservedReceipt,
	) => {
		const discovery = discover();
		const sample = memory();
		return lock(() =>
			operation(
				inspect(sample, freeDiskBytes(), discovery, reservedReceipt, holder),
			),
		);
	};
	const unavailable = (error: unknown): MachineAdmissionStatus => ({
		count: null,
		cap: null,
		holdReason: `Machine admission check failed; new runs are held: ${String(error)}`,
	});
	return {
		/**
		 * Whether a run a restart interrupted may continue now: the memory
		 * available is above the floor and the previous one had time to show
		 * its use. Returns why it waits, or null when it may continue.
		 */
		resumeStep(receipt: string, urgent = false): string | null {
			checkStore();
			receipt = resolve(receipt);
			try {
				return inspectLocked(undefined, ({ state, memoryHold, stepMs }) => {
					const wait = takeResumeStep(state.resumes, receipt, {
						memoryHold,
						now: Date.now(),
						stepMs,
						urgent,
					});
					save(state);
					return wait;
				});
			} catch (error) {
				return unavailable(error).holdReason;
			}
		},
		/** How far the interrupted runs are back, or null when none waits. */
		resumeProgress() {
			try {
				return resumeProgress(readState().resumes, Date.now());
			} catch {
				return null;
			}
		},
		/**
		 * The receipt in this runner folder to start now, or null. A runner
		 * asks between passes, so a step is not left until a pass reaches it.
		 */
		resumeTurn(runnerDirectory: string): string | null {
			try {
				checkStore();
				const { resumes } = readState();
				if (
					![resumes.waiting, resumes.urgent].some(
						(asked) => Object.keys(asked).length,
					)
				)
					return null;
				const folder = resolve(runnerDirectory);
				return inspectLocked(undefined, ({ state, memoryHold, stepMs }) => {
					const now = Date.now();
					const turn = resumeTurn(state.resumes, {
						mine: (receipt) => dirname(receipt) === folder,
						gone: (receipt) => {
							const { row } = readReceipt(checkPath(receipt));
							return row?.phase === "settled";
						},
						open: !memoryHold && now - state.resumes.lastAt >= stepMs,
						now,
					});
					save(state);
					return turn;
				});
			} catch {
				return null;
			}
		},
		/** Keeps this runner folder's waiting runs while it cannot try them. */
		setAsideResumes(runnerDirectory: string) {
			try {
				checkStore();
				const folder = resolve(runnerDirectory);
				const mine = (receipt: string) => dirname(receipt) === folder;
				const { resumes } = readState();
				if (
					![resumes.waiting, resumes.urgent].some((asked) =>
						Object.keys(asked).some(mine),
					)
				)
					return;
				lock(() => {
					const state = readState();
					setAsideResumes(state.resumes, mine, Date.now());
					save(state);
				});
			} catch {
				// The runner asks again and the entries age out on their own.
			}
		},
		/** Ends a turn `resumeTurn` gave, after the runner tried to start it. */
		endResumeTurn(receipt: string) {
			try {
				checkStore();
				lock(() => {
					const state = readState();
					endResumeTurn(state.resumes, resolve(receipt));
					save(state);
				});
			} catch {
				// The pass asks again and the entry ages out on its own.
			}
		},
		/** The receipts of interrupted runs still waiting for their step. */
		waitingResumes(): ReadonlySet<string> {
			try {
				const { resumes } = readState();
				resumeProgress(resumes, Date.now());
				return new Set(Object.keys(resumes.waiting));
			} catch {
				return new Set();
			}
		},
		/** Advisory counts for routing; the executor claim rechecks under the lock. */
		sharedAccountLoad(): ReadonlyMap<string, number> | null {
			try {
				checkStore();
				const discovery = discover();
				return lock(() => {
					const { state, sharedAccounts } = inspectOccupancy(discovery);
					const counts = new Map<string, number>();
					for (const key of sharedAccounts.values())
						counts.set(key, (counts.get(key) ?? 0) + 1);
					save(state);
					return counts;
				});
			} catch {
				return null;
			}
		},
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
			urgent = false,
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
			receipt = resolve(receipt);
			try {
				return inspectLocked(
					undefined,
					({ state, active, preparing, status, memoryHold, stepMs }) => {
						const row = readReceipt(receipt).row;
						// A lapsed Attempt is an interrupted run coming back, unless
						// its turn already runs.
						const interrupted =
							!continuing &&
							row?.outcome === "expired" &&
							!row.liveCheckouts?.some((live) => live.repo === row.repo);
						const hold = status.holdReason;
						// Urgent Work takes turns with returning runs instead of
						// waiting behind all of them.
						const returning = newWorkHold(state.resumes, Date.now());
						const stepped =
							!continuing &&
							!row?.liveCheckouts?.length &&
							(interrupted || (urgent && !!returning));
						const step = (memory: string | null) =>
							takeResumeStep(state.resumes, receipt, {
								memoryHold: memory,
								now: Date.now(),
								stepMs,
								urgent,
								interrupted,
							});
						if (hold && !(continuing && active.has(receipt))) {
							if (stepped && hold === memoryHold) step(memoryHold);
							save(state);
							return { status };
						}
						const waits = stepped
							? step(null)
							: continuing || row?.liveCheckouts?.length
								? null
								: returning;
						if (waits) {
							save(state);
							return { status: { ...status, holdReason: waits } };
						}
						// Several runners here can serve the same Work: runners of one
						// tool for different projects, or an any-local runner beside a
						// tool's own. Each prepared a checkout and all but one lost at
						// admission. Once an Attempt exists the server decides.
						const work = receiptWork(receipt);
						if (
							work &&
							!continuing &&
							preparing.some(
								(path) =>
									dirname(path) !== dirname(receipt) &&
									receiptWork(path) === work,
							)
						) {
							save(state);
							return { status: { ...status, holdReason: PREPARING_ELSEWHERE } };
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
							claimExecutor: (executor, cap, shared) => {
								try {
									checkStore();
									return inspectLocked(
										receipt,
										({ state, active, sharedAccounts, status }) => {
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
											if (cap !== undefined && count >= cap)
												return `${executor} run cap reached (${count}/${cap}); new runs are held`;
											if (shared) {
												sharedAccounts.delete(receipt);
												const inUse = [...sharedAccounts.values()].filter(
													(key) => key === shared.key,
												).length;
												const hold = sharedAccountCapReason(shared, inUse);
												if (hold) return hold;
											}
											reservation.executor = executor;
											reservation.sharedAccountSlot = shared?.key;
											save(state);
											return null;
										},
									);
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
					},
					receipt,
				);
			} catch (error) {
				return { status: unavailable(error) };
			}
		},
		/**
		 * Asks the lowest-priority pausable run on this Mac to give its slot to
		 * urgent Work held by the run cap. Returns the run asked, the run already
		 * asked for this Work, or null when no run can pause.
		 */
		requestPreemption(urgent: {
			itemId: string;
			title?: string;
			receipt: string;
		}): { itemId: string; title?: string; receipt: string } | null {
			checkStore();
			try {
				const urgentReceipt = resolve(urgent.receipt);
				return inspectLocked(
					undefined,
					({ state, active, status }) => {
						if (!status.holdReason?.startsWith(MACHINE_RUN_CAP_REACHED)) {
							save(state);
							return null;
						}
						const asked = Object.entries(state.preemptions).find(
							([, entry]) => entry.urgentItemId === urgent.itemId,
						);
						if (asked) {
							save(state);
							const row = readReceipt(asked[0]).row;
							return {
								itemId: row?.itemId ?? "",
								title: row?.title,
								receipt: asked[0],
							};
						}
						const victim = requestPause(state.preemptions, active, {
							itemId: urgent.itemId,
							title: urgent.title,
							receipt: urgentReceipt,
						});
						save(state);
						return victim;
					},
					urgentReceipt,
				);
			} catch {
				return null;
			}
		},
		/** The open pause request for this run's receipt, if any. */
		preemptionFor(receipt: string): PreemptionRequest | null {
			try {
				const entry = readState().preemptions[resolve(receipt)];
				return entry && !entry.pausedAt
					? {
							urgentItemId: entry.urgentItemId,
							...(entry.urgentTitle ? { urgentTitle: entry.urgentTitle } : {}),
							requestedAt: entry.requestedAt,
						}
					: null;
			} catch {
				return null;
			}
		},
		/**
		 * Records the answer to a pause request: `paused` keeps the slots until
		 * the urgent run starts and the paused run resumes; otherwise the
		 * request is dropped so the urgent Work can ask another run.
		 */
		answerPreemption(receipt: string, paused: boolean) {
			checkStore();
			receipt = resolve(receipt);
			lock(() => {
				const state = readState();
				const entry = state.preemptions[receipt];
				if (!entry) return;
				if (paused) entry.pausedAt = Date.now();
				else delete state.preemptions[receipt];
				save(state);
			});
		},
		/** True when this paused run can take a slot back without displacing urgent Work. */
		canResume(receipt: string): boolean {
			checkStore();
			try {
				return inspectLocked(
					undefined,
					({ state, status }) => {
						save(state);
						return !status.holdReason;
					},
					resolve(receipt),
				);
			} catch {
				return false;
			}
		},
	};
}
