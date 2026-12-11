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

export class K2DerivedRuntimeEventPublisher implements DerivedRuntimeEventSink {
	private readonly encoder = new TextEncoder();

	constructor(private readonly stream: K2StreamBinding) {}

	async publish(event: TediRuntimeEvent): Promise<void> {
		const envelope = deriveRuntimeEvent(event);
		const result = await this.stream.send([
			{
				content: this.encoder.encode(JSON.stringify(envelope)),
				headers: {
					"content-type": "application/json",
					"event-type": envelope.type,
					"schema-version": String(envelope.version),
				},
			},
		]);
		if (!result.success) {
			const error = new Error(result.error?.message ?? "K2 produce failed");
			Object.assign(error, { retryable: result.error?.retryable ?? false });
			throw error;
		}
	}
}
