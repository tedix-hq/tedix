import { RuntimeStreamEventSchema } from "@tedix/api-contract/schemas/runtime-submissions";
import {
	CAPN_CONVERSATION_STREAM_ID,
	CAPN_MAX_CURSOR_RUNS,
	type CapnEventFrame,
	capnFrameId,
	capnStreamKey,
	type CapnStreamCursor,
} from "@/capnweb/contract";
import {
	type ConversationResumeWatermarks,
	type ConversationStreamFrame,
	type ConversationStreamStatus,
	getConversationResumeWatermarks,
	recordStreamFrame,
} from "@/lib/conversation-stream";

export function createCapnChatState(options: {
	conversationId: string;
	resumeWatermarks?: ConversationResumeWatermarks | null;
	onFrame: (frame: ConversationStreamFrame) => void;
	onStatus?: (status: ConversationStreamStatus) => void;
	recordWireOffset?: (streamKey: string, offset: number) => void;
	recordCursorReset?: () => void;
}) {
	const frames = new Map<string, ConversationStreamFrame>();
	const resume = (
		options.resumeWatermarks === null
			? null
			: (options.resumeWatermarks ?? getConversationResumeWatermarks())
	)?.open(options.conversationId);
	// Positions come from server snapshots and frame offsets, including the
	// cursor a cleanly settled predecessor parked for this conversation.
	let cursor: CapnStreamCursor | null = resume?.seed ?? null;
	let resumeFailures = 0;

	const setCursor = (next: CapnStreamCursor | null) => {
		cursor = next;
		resume?.advance(next);
	};

	const advanceCursor = (frame: CapnEventFrame) => {
		const positions = new Map(
			[...(cursor?.runs ?? (cursor === null ? [] : [cursor]))]
				.reverse()
				.map((position) => [position.runId, position.offset]),
		);
		const previous = positions.get(frame.runId) ?? 0;
		positions.delete(frame.runId);
		positions.set(frame.runId, Math.max(previous, frame.nextOffset));
		const runs = [...positions]
			.slice(-CAPN_MAX_CURSOR_RUNS)
			.reverse()
			.map(([runId, offset]) => ({ runId, offset }));
		// Keep the primary anchor on a real run when possible: snapshot and
		// liveness probes resolve that slot as a run. The conversation lane
		// still carries its own position in `runs`.
		const primaryRunId =
			frame.runId === CAPN_CONVERSATION_STREAM_ID
				? (cursor?.runId ?? frame.runId)
				: frame.runId;
		const primaryOffset = positions.get(primaryRunId) ?? frame.nextOffset;
		setCursor(
			runs.length > 1
				? { runId: primaryRunId, offset: primaryOffset, runs }
				: { runId: primaryRunId, offset: primaryOffset },
		);
	};

	return {
		getCursor: () => cursor,
		setCursor,
		// Arrival order: offsets restart at 0 for each run.
		getFrames: () => [...frames.values()],
		setStatus(status: ConversationStreamStatus) {
			// "open" follows replay and subscribe, so the watermark is safe to
			// park unless delivery later throws or the connection is lost.
			if (status === "open") resume?.settle();
			else if (status !== "idle") resume?.unsettle();
			options.onStatus?.(status);
		},
		parkCursor() {
			resume?.close();
		},
		resetResumeFailures() {
			resumeFailures = 0;
		},
		recordResumeFailure() {
			if (cursor === null) return;
			// Retry once with the same cursor: the first failure may be a
			// transport blip. Drop it on a second failure so an unresolvable
			// run can't pin this machine (or its successor) to a dead cursor.
			if (resumeFailures === 0) {
				resumeFailures += 1;
				return;
			}
			resume?.reset();
			cursor = null;
			resumeFailures = 0;
			options.recordCursorReset?.();
		},
		deliver(frame: CapnEventFrame, noteFrame: () => void) {
			if (
				typeof frame?.runId !== "string" ||
				frame.runId === "" ||
				!Number.isInteger(frame.offset) ||
				frame.offset < 0 ||
				!Number.isInteger(frame.nextOffset) ||
				frame.nextOffset <= frame.offset
			) {
				return;
			}
			noteFrame();
			options.recordWireOffset?.(
				capnStreamKey(options.conversationId, frame.runId),
				frame.offset,
			);
			// Advance across well-formed positions even if the event can't be
			// decoded. Dedupe tracks only events the client delivered.
			advanceCursor(frame);
			const parsed = RuntimeStreamEventSchema.safeParse(frame.event);
			if (!parsed.success) return;
			const streamFrame: ConversationStreamFrame = {
				offset: frame.offset,
				eventId: capnFrameId({
					conversationId: options.conversationId,
					runId: frame.runId,
					offset: frame.offset,
				}),
				event: parsed.data,
			};
			if (!recordStreamFrame(frames, streamFrame)) return;
			try {
				options.onFrame(streamFrame);
			} catch (error) {
				// A throwing listener may not have folded the frame, so an
				// eventual successor cannot safely resume past it.
				resume?.unsettle();
				throw error;
			}
		},
	};
}
