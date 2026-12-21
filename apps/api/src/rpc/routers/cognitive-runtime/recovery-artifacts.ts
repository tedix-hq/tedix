import type { TediRuntimeEventRow } from "@tedix/db/queries/tedi-runtime-event-writes";
import { bestRuntimeText } from "@tedix/api-contract/utils/runtime-events";
import { nonNullRecord } from "./runtime-event-normalize";

export function contentFromRuntimeEventRow(
	row: TediRuntimeEventRow,
): string | undefined {
	const payload = nonNullRecord(row.payload);
	return bestRuntimeText(
		row.delta,
		payload?.content,
		payload?.text,
		payload?.message,
		payload?.data,
	);
}

/**
 * Assemble the final assistant message text from a list of `message.delta`
 * rows for a single run. Runtime cognitive streams can emit deltas with
 * mixed semantics observed in production (see
 * `pi-embedded-subscribe.handlers.messages.ts` + ledger audit on
 * f5048ecf/0562024d/49bc21a9/8b8c01b9):
 *
 *   - Cumulative path: each delta carries the full running text. Sequences
 *     are monotonic, content grows as a prefix-extension of prior deltas.
 *   - Chunked path: deltas carry only the new fragment. Concatenated in
 *     sequence order they reconstruct the full message.
 *   - Mixed: the same `sequence` may have BOTH a cumulative row and a
 *     chunked-fragment row (re-emission across the bridge). Trailing
 *     deltas may even be short fragments (e.g. " contradictions.") that
 *     individually do NOT represent the full reply.
 *
 * Strategy:
 *   1. Group by `sequence`, keep the longest content per sequence (the
 *      cumulative form if present, otherwise the only fragment available).
 *   2. Walk the grouped deltas in sequence order. If each successive
 *      content is a strict prefix-extension of the previous (cumulative
 *      mode), the final text is the longest cumulative delta.
 *   3. If the chain breaks (chunked mode), concatenate the per-sequence
 *      longest fragments in order to reconstruct the message.
 *   4. Always prefer the longest available text — never let a trailing
 *      short fragment win, which was the original truncation bug.
 */

export /**
 * Assemble the final assistant message text from a list of `message.delta`
 * rows for a single run. Runtime cognitive streams can emit deltas with
 * mixed semantics observed in production (see
 * `pi-embedded-subscribe.handlers.messages.ts` + ledger audit on
 * f5048ecf/0562024d/49bc21a9/8b8c01b9):
 *
 *   - Cumulative path: each delta carries the full running text. Sequences
 *     are monotonic, content grows as a prefix-extension of prior deltas.
 *   - Chunked path: deltas carry only the new fragment. Concatenated in
 *     sequence order they reconstruct the full message.
 *   - Mixed: the same `sequence` may have BOTH a cumulative row and a
 *     chunked-fragment row (re-emission across the bridge). Trailing
 *     deltas may even be short fragments (e.g. " contradictions.") that
 *     individually do NOT represent the full reply.
 *
 * Strategy:
 *   1. Group by `sequence`, keep the longest content per sequence (the
 *      cumulative form if present, otherwise the only fragment available).
 *   2. Walk the grouped deltas in sequence order. If each successive
 *      content is a strict prefix-extension of the previous (cumulative
 *      mode), the final text is the longest cumulative delta.
 *   3. If the chain breaks (chunked mode), concatenate the per-sequence
 *      longest fragments in order to reconstruct the message.
 *   4. Always prefer the longest available text — never let a trailing
 *      short fragment win, which was the original truncation bug.
 */
type AssembledCompletion = {
	content: string;
	sourceRow: TediRuntimeEventRow | undefined;
	mode: "cumulative" | "chunked" | "longest";
};

export function assembleCompletedContentFromDeltas(
	deltas: TediRuntimeEventRow[],
): AssembledCompletion {
	if (deltas.length === 0) {
		return {
			content: "",
			sourceRow: undefined,
			mode: "longest",
		};
	}

	// Group by sequence. When the bridge re-emits a delta with both
	// cumulative and chunked variants at the same sequence number, keep
	// the longest content (the cumulative form). Deltas with a null
	// sequence get a unique synthetic key based on insertion order so they
	// are preserved individually.
	const grouped = new Map<
		string,
		{
			row: TediRuntimeEventRow;
			content: string;
			sequence: number | null;
			order: number;
		}
	>();
	deltas.forEach((row, index) => {
		const content = contentFromRuntimeEventRow(row) ?? "";
		const key =
			row.sequence !== null && row.sequence !== undefined
				? `seq:${row.sequence}`
				: `idx:${index}`;
		const prior = grouped.get(key);
		if (!prior || content.length > prior.content.length) {
			grouped.set(key, {
				row,
				content,
				sequence: row.sequence ?? null,
				order: index,
			});
		}
	});
	const ordered = [...grouped.values()].sort((a, b) => {
		if (a.sequence !== null && b.sequence !== null) {
			if (a.sequence !== b.sequence) return a.sequence - b.sequence;
		} else if (a.sequence !== null) {
			return -1;
		} else if (b.sequence !== null) {
			return 1;
		}
		return a.order - b.order;
	});

	// Track the longest single delta as a safety fallback.
	let longest: (typeof ordered)[number] | undefined = ordered[0];
	if (!longest) {
		return {
			content: "",
			sourceRow: undefined,
			mode: "longest",
		};
	}
	for (const entry of ordered) {
		if (entry.content.length > longest.content.length) longest = entry;
	}

	// Detect cumulative-mode: each successive longer delta must be a
	// prefix-extension of the running best. Shorter deltas at later
	// sequences are treated as stale/late-arriving chunk fragments and
	// ignored (they must NOT truncate the final text). Cumulative mode
	// is broken only by a strictly-longer delta that does NOT extend the
	// running best — that is the only signal of a genuinely chunked
	// stream where each delta is a new fragment.
	let cumulativeBest: (typeof ordered)[number] | undefined;
	let cumulativeOk = true;
	let cumulativeExtensions = 0;
	for (const entry of ordered) {
		if (!entry.content) continue;
		if (!cumulativeBest) {
			cumulativeBest = entry;
			continue;
		}
		if (entry.content.length <= cumulativeBest.content.length) {
			// Shorter or equal-length delta — treat as a stale chunk
			// fragment regardless of whether it's a prefix of the
			// running best. It cannot represent the full message because
			// we have already seen a longer cumulative form.
			continue;
		}
		if (entry.content.startsWith(cumulativeBest.content)) {
			cumulativeBest = entry;
			cumulativeExtensions += 1;
		} else {
			cumulativeOk = false;
			break;
		}
	}
	// Multi-turn detection: a single runId can carry MULTIPLE assistant
	// turns (re-prompts within the same run). Each turn restarts cumulative
	// from "" — earlier turns end up shorter than the running best and get
	// dropped by the loop above, so the final text would be just the
	// longest single turn. Detect a turn boundary as: a shorter delta that
	// is NOT a prefix of the running best AND is itself subsequently
	// extended by a later delta. (A short non-prefix with no extension is a
	// stale chunk fragment from the same turn — see regression 0562024d.)
	let multiTurnDetected = false;
	{
		let best = "";
		for (let i = 0; i < ordered.length; i++) {
			const entry = ordered[i];
			if (!entry?.content) continue;
			if (entry.content.startsWith(best)) {
				best = entry.content;
				continue;
			}
			// Non-prefix of running best — candidate turn restart. Confirm
			// by scanning forward for a later delta that prefix-extends it.
			for (let j = i + 1; j < ordered.length; j++) {
				const next = ordered[j];
				if (!next?.content) continue;
				if (
					next.content.length > entry.content.length &&
					next.content.startsWith(entry.content)
				) {
					multiTurnDetected = true;
					break;
				}
			}
			if (multiTurnDetected) break;
		}
	}
	if (multiTurnDetected) cumulativeOk = false;
	// Require at least one observed extension before trusting cumulative
	// mode — a single delta could be either a cumulative full text or a
	// lone chunk fragment, but with no chain we can't tell. Fall back to
	// the longest single delta in that case (which equals the only delta
	// when there is just one).
	if (cumulativeOk && cumulativeBest && cumulativeExtensions === 0) {
		cumulativeOk = ordered.filter((e) => e.content).length === 1;
	}
	if (cumulativeOk && cumulativeBest) {
		return {
			content: cumulativeBest.content,
			sourceRow: cumulativeBest.row,
			mode: "cumulative",
		};
	}

	// Chunked / multi-turn mode: collapse maximal cumulative-prefix runs to
	// their longest delta, then concatenate those segment maxima. Some runtime
	// transports emit cumulative deltas per assistant turn: each frame carries
	// the full running text. A single
	// `runId` can carry MULTIPLE assistant turns (re-prompts within the same
	// run), and each turn restarts cumulative from "". Without segmenting,
	// raw concat of every delta produces the catastrophic
	// "Hi—Hi—,Hi—, andHi—, and I…" duplication.
	const segments: string[] = [];
	let segmentBest = "";
	for (const entry of ordered) {
		if (!entry.content) continue;
		if (entry.content === segmentBest) continue;
		if (entry.content.startsWith(segmentBest)) {
			// Prefix-extension of the current turn — keep the longer text.
			segmentBest = entry.content;
			continue;
		}
		// Non-prefix => turn boundary. Flush the previous turn and start fresh.
		if (segmentBest) segments.push(segmentBest);
		segmentBest = entry.content;
	}
	if (segmentBest) segments.push(segmentBest);
	// Confirmed cumulative turns are complete replies; raw token chunks must
	// still join byte-for-byte so words split across deltas stay intact.
	const concatenated = segments.join(multiTurnDetected ? "\n\n" : "");

	// Safety: if concatenation produced something shorter than the single
	// longest delta we observed (which can happen when one delta already
	// contains the full text and the surrounding ones are fragments of
	// it), prefer the longest delta. This guarantees we never truncate.
	if (longest && longest.content.length > concatenated.length) {
		return {
			content: longest.content,
			sourceRow: longest.row,
			mode: "longest",
		};
	}
	const tail = ordered[ordered.length - 1] ?? longest;
	return {
		content: concatenated,
		sourceRow: tail.row,
		mode: "chunked",
	};
}
