import type { NativeContainerSandbox } from "@tedix/container-runtime/sandbox";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";

export interface LaunchRequest {
	executionId: string;
	argv: readonly [string, ...string[]];
	cwd?: string;
	env?: Record<string, string>;
	timeout?: number;
	metadata?: {
		command: string;
		cwd: string;
		context: Record<string, unknown>;
		timeoutMs: number | null;
	};
}

type Association = { metadata?: LaunchRequest["metadata"] } & (
	| { fingerprint: string; state: "dispatching" }
	| { fingerprint: string; state: "started"; nativeId: string }
	| {
			fingerprint: string;
			state: "terminal";
			nativeId: string;
			exitCode: number | null;
			startedAt?: string;
			endedAt?: string;
			timedOut?: boolean;
			signal?: number;
			error?: string;
	  }
);

export async function launchExecution(
	storage: DurableObjectStorage,
	processes: Pick<
		NativeContainerSandbox<unknown>,
		"startProcess" | "getProcess"
	>,
	request: LaunchRequest,
) {
	if (!request.executionId) throw new Error("Execution identity is required");
	const canonical = JSON.stringify([
		request.argv,
		request.cwd ?? null,
		Object.entries(request.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
		request.timeout ?? null,
		request.metadata ?? null,
	]);
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(canonical),
	);
	const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	const key = `execution:${request.executionId}`;
	const claimed = await storage.transaction(async (transaction) => {
		const existing = await transaction.get<Association>(key);
		if (existing) {
			if (existing.fingerprint !== fingerprint)
				throw new Error(
					"Execution identity was reused with different launch arguments",
				);
			return false;
		}
		await transaction.put(key, {
			state: "dispatching",
			fingerprint,
			metadata: request.metadata,
		} satisfies Association);
		return true;
	});
	if (!claimed)
		return (await readExecutionAssociation(
			storage,
			processes,
			request.executionId,
		))!;
	// No native launch occurs within the storage transaction. A lost response
	// leaves the durable dispatching record and can never trigger a repeat.
	try {
		const process = await processes.startProcess(
			request.executionId,
			request.argv,
			{
				cwd: request.cwd,
				env: request.env,
				timeout: request.timeout,
			},
		);
		await storage.put(key, {
			state: "started",
			fingerprint,
			nativeId: process.id,
			metadata: request.metadata,
		} satisfies Association);
		return {
			state: "started" as const,
			executionId: request.executionId,
			nativeId: process.id,
			metadata: request.metadata,
		};
	} catch (error) {
		console.error({
			component: "tedi.workstation.runtime",
			event: "native_launch_unconfirmed",
			message:
				"workstation native launch outcome could not be durably confirmed",
			exception: exceptionTopology(error),
		});
		return {
			state: "unknown" as const,
			executionId: request.executionId,
			observation: "unavailable" as const,
			metadata: request.metadata,
		};
	}
}

export async function readExecutionAssociation(
	storage: DurableObjectStorage,
	processes: Pick<NativeContainerSandbox<unknown>, "getProcess">,
	executionId: string,
) {
	const key = `execution:${executionId}`;
	let record = await storage.get<Association>(key);
	if (!record) return null;
	if (record.state === "started") {
		const startedRecord = record;
		try {
			const process = await processes.getProcess(startedRecord.nativeId);
			const status = process ? await process.status() : null;
			if (status && (status.state === "exited" || status.state === "error")) {
				const terminal: Association = {
					...startedRecord,
					state: "terminal",
					exitCode: status.state === "exited" ? status.exit.code : null,
					startedAt: status.startedAt,
					endedAt: status.endedAt,
					...(status.state === "exited"
						? {
								timedOut: status.exit.timedOut,
								signal: status.exit.signal,
							}
						: { error: status.error.message }),
				};
				record = await storage.transaction(async (transaction) => {
					const current = await transaction.get<Association>(key);
					if (
						current?.state === "started" &&
						current.fingerprint === startedRecord.fingerprint &&
						current.nativeId === startedRecord.nativeId
					) {
						await transaction.put(key, terminal);
						return terminal;
					}
					return current ?? startedRecord;
				});
			}
		} catch {
			// Native observation is not authority to mutate or replay the launch.
		}
	}
	if (record.state === "terminal") {
		return {
			state: "terminal" as const,
			executionId,
			nativeId: record.nativeId,
			exitCode: record.exitCode,
			startedAt: record.startedAt,
			endedAt: record.endedAt,
			timedOut: record.timedOut,
			signal: record.signal,
			error: record.error,
			metadata: record.metadata,
		};
	}
	return record.state === "started"
		? {
				state: "started" as const,
				executionId,
				nativeId: record.nativeId,
				metadata: record.metadata,
			}
		: {
				state: "unknown" as const,
				executionId,
				observation: "unavailable" as const,
				metadata: record.metadata,
			};
}
