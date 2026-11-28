const PREFIX = "tedix-dispatch-phase ";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ID = /^[a-z0-9_-]{1,100}$/i;
let emittedReadId: string | undefined;
let emittedPhases = 0;
const HTTP_PHASES = new Set([
	"cooldown-wait",
	"http-sent",
	"http-headers",
	"http-error",
	"native-response",
]);

/** Only correlation IDs and timestamps cross the diagnostic stderr channel. */
export function emitDispatchReadPhase(
	phase: string,
	ids: {
		traceId?: string | null;
		requestId?: string | null;
		gatewayRequestId?: string | null;
	} = {},
) {
	const readId = process.env.TEDIX_DISPATCH_READ_ID;
	if (!readId || !UUID.test(readId) || !HTTP_PHASES.has(phase)) return;
	if (readId !== emittedReadId) {
		emittedReadId = readId;
		emittedPhases = 0;
	}
	if (emittedPhases++ >= 12) return;
	try {
		const safeIds: Record<string, string> = {};
		for (const key of ["traceId", "requestId", "gatewayRequestId"] as const) {
			const value = ids[key];
			if (typeof value === "string" && ID.test(value)) safeIds[key] = value;
		}
		process.stderr.write(
			`${PREFIX}${JSON.stringify({ readId, phase, at: Date.now(), ...safeIds })}\n`,
		);
	} catch {
		// Diagnostics must not change transport or authority outcomes.
	}
}

/** One bounded record per child; missing phases stay absent rather than inferred. */
export class DispatchReadTrace {
	readonly id = crypto.randomUUID();
	private phases: Record<string, number> = {};
	private http: Array<Record<string, string | number>> = [];
	private pending = "";
	private dropping = false;
	private nextSample = performance.now() + 100;
	private maxLagMs = 0;
	private timer = setInterval(() => {
		this.sample();
		this.nextSample = performance.now() + 100;
	}, 100);

	constructor(
		private context: {
			callId: string;
			operation: string;
			queuedAt: number;
			cooldownUntil: number;
		},
		private log: (record: Record<string, unknown>) => void,
	) {
		this.timer.unref();
		this.mark("startedAt");
	}
	private sample() {
		this.maxLagMs = Math.max(
			this.maxLagMs,
			performance.now() - this.nextSample,
		);
	}
	mark(phase: string) {
		this.sample();
		this.phases[phase] ??= Date.now();
	}
	stderr(chunk: Buffer) {
		// Arbitrary stderr is discarded, including overlong lines and all non-allowlisted fields.
		for (const part of chunk.toString("utf8").split(/(?<=\n)/)) {
			if (!this.dropping) this.pending += part;
			if (this.pending.length > 2048) {
				this.pending = "";
				this.dropping = true;
			}
			if (!part.endsWith("\n")) continue;
			if (
				!this.dropping &&
				this.pending.startsWith(PREFIX) &&
				this.http.length < 12
			) {
				try {
					const row = JSON.parse(this.pending.slice(PREFIX.length));
					if (
						row.readId === this.id &&
						HTTP_PHASES.has(row.phase) &&
						Number.isSafeInteger(row.at) &&
						row.at > 0
					) {
						const safe: Record<string, string | number> = {
							phase: row.phase,
							at: row.at,
							observedAt: Date.now(),
						};
						for (const key of ["traceId", "requestId", "gatewayRequestId"])
							if (typeof row[key] === "string" && ID.test(row[key]))
								safe[key] = row[key];
						this.http.push(safe);
					}
				} catch {}
			}
			this.pending = "";
			this.dropping = false;
		}
	}
	settled() {
		this.mark("settledAt");
		clearInterval(this.timer);
	}
	continued() {
		this.mark("continuedAt");
		clearInterval(this.timer);
		try {
			this.log({
				event: "dispatch-read-phases",
				readId: this.id,
				...this.context,
				...this.phases,
				maxEventLoopLagMs: Math.round(Math.max(0, this.maxLagMs)),
				http: this.http,
				phaseLimitReached: this.http.length === 12,
			});
		} catch {
			// A failed diagnostic sink cannot turn a completed read into a retry.
		}
	}
}
