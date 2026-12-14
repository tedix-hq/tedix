import {
	DERIVED_RUNTIME_EVENT_VERSION,
	DerivedRuntimeEventEnvelopeSchema,
	type DerivedRuntimeEventEnvelope,
} from "@tedix/api-contract/schemas/derived-events";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";

export interface K2Record {
	content: Uint8Array;
	headers?: Record<string, string>;
}

export interface K2SendResult {
	success: boolean;
	error?: { message: string; retryable: boolean };
}

/** Minimal current Cloudflare K2 Workers binding surface. */
export interface K2StreamBinding {
	send(records: K2Record[]): Promise<K2SendResult>;
}

export interface DerivedRuntimeEventSink {
	publish(event: TediRuntimeEvent): Promise<void>;
}

/** Selects structural fields only. `event.payload` is never read. */
export function deriveRuntimeEvent(
	event: TediRuntimeEvent,
): DerivedRuntimeEventEnvelope {
	return DerivedRuntimeEventEnvelopeSchema.parse({
		version: DERIVED_RUNTIME_EVENT_VERSION,
		type: "tedix.runtime-event.derived",
		eventId: event.id,
		tediId: event.tediId,
		runId: event.runId ?? null,
		kind: event.kind,
		sequence: event.sequence ?? null,
		occurredAt: event.createdAt,
		runtimeBackend: event.runtime?.backend ?? null,
	});
}

/** Send attempts per event; consumers dedupe on `eventId`, so resends are safe. */
export const K2_SEND_ATTEMPTS = 3;
const K2_RETRY_DELAYS_MS = [250, 1000];
const K2_ERROR_MESSAGE_MAX = 200;

/** K2 send failure carrying the bounded, payload-free facts operators need. */
export class K2PublishError extends Error {
	constructor(
		message: string,
		readonly retryable: boolean,
		readonly attempts: number,
	) {
		super(message.slice(0, K2_ERROR_MESSAGE_MAX));
	}
}

export class K2DerivedRuntimeEventPublisher implements DerivedRuntimeEventSink {
	private readonly encoder = new TextEncoder();

	constructor(
		private readonly stream: K2StreamBinding,
		private readonly sleep: (ms: number) => Promise<void> = (ms) =>
			new Promise((resolve) => setTimeout(resolve, ms)),
	) {}

	async publish(event: TediRuntimeEvent): Promise<void> {
		const envelope = deriveRuntimeEvent(event);
		const record: K2Record = {
			content: this.encoder.encode(JSON.stringify(envelope)),
			headers: {
				"content-type": "application/json",
				"event-type": envelope.type,
				"schema-version": String(envelope.version),
			},
		};
		for (let attempt = 1; ; attempt++) {
			let failure: { message: string; retryable: boolean };
			try {
				const result = await this.stream.send([record]);
				if (result.success) return;
				failure = {
					message: result.error?.message ?? "K2 produce failed",
					retryable: result.error?.retryable ?? false,
				};
			} catch (error) {
				// A thrown send is a transport failure, not a rejected record.
				failure = {
					message: error instanceof Error ? error.message : String(error),
					retryable: true,
				};
			}
			if (!failure.retryable || attempt >= K2_SEND_ATTEMPTS)
				throw new K2PublishError(failure.message, failure.retryable, attempt);
			await this.sleep(K2_RETRY_DELAYS_MS[attempt - 1] ?? 1000);
		}
	}
}
