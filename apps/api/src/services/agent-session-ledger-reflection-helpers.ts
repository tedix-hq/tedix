import {
	type LedgerLessonSource,
	parseReflectedLessons,
} from "@tedix/context-core/request-ledger";
import {
	getAgentSessionInferenceReflection,
	getAgentSessionLessonReflection,
	recordAgentSessionInferenceReflection,
	recordAgentSessionLessonReflection,
} from "@tedix/db/queries/agent-session-reflections";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { LedgerProcessingModel } from "./agent-session-ledger-model";
import {
	type SessionScope,
	sourceKey,
	writeInferenceDiagnostic,
} from "./agent-session-ledger-scope";

export function isReusableLessonReflection(
	raw: string,
	sources: readonly LedgerLessonSource[],
): boolean {
	try {
		const lessons = JSON.parse(raw)?.lessons;
		return (
			Array.isArray(lessons) &&
			parseReflectedLessons(raw, "", "", sources).length === lessons.length
		);
	} catch {
		return false;
	}
}

export async function reflectSessionLessons(
	db: DbQueryClient,
	model: LedgerProcessingModel,
	input: SessionScope & { sourceEventId?: string; repository: string | null },
	sources: readonly LedgerLessonSource[],
	writeReceipt: (write: () => Promise<void>) => Promise<void>,
	previous?: { response: string },
): Promise<string | null> {
	const receipt =
		input.sourceEventId && model.lessonReflectionIdentity
			? {
					...input,
					id: input.sourceEventId,
					inputKey: await sourceKey([
						JSON.stringify({
							version: 1,
							identity: model.lessonReflectionIdentity,
							repository: input.repository,
							sources,
						}),
					]),
				}
			: null;
	if (receipt) {
		const saved = await getAgentSessionLessonReflection(db, receipt);
		if (saved !== null && isReusableLessonReflection(saved, sources)) {
			writeInferenceDiagnostic(() =>
				console.info({
					event: "agent_session.inference_reused",
					surface: "agent-session-lesson-reflector",
					reason: "same_event_input",
				}),
			);
			return saved;
		}
	}
	if (!previous && model.skipInference)
		writeInferenceDiagnostic(() =>
			console.info({
				event: "agent_session.inference_gate",
				surface: "lesson",
				decision: "called",
				reason: "no_previous_reflection",
				latencyMs: 0,
				requests: 0,
			}),
		);
	const skip =
		previous &&
		(await model.skipInference?.({
			surface: "lesson",
			state: { previous, current: sources.at(-1) },
		}));
	const raw = skip ? '{"lessons":[]}' : await model.reflectLessons(sources);
	if (!receipt || raw === null) return raw;
	// Never checkpoint candidates the evidence parser would discard.
	if (!isReusableLessonReflection(raw, sources)) return raw;
	await writeReceipt(() =>
		recordAgentSessionLessonReflection(db, { ...receipt, response: raw }),
	);
	return raw;
}

export async function reflectSessionBookkeeping(
	db: DbQueryClient,
	model: LedgerProcessingModel,
	input: SessionScope & {
		sourceEventId?: string;
		turn: string;
		activity: string | null;
		repository: string | null;
		sourceAt: string;
	},
	phase: "status" | "intake",
	systemPrompt: string,
	reflect: () => Promise<string | null>,
	reusable: (raw: string) => boolean,
	writeReceipt: (write: () => Promise<void>) => Promise<void>,
): Promise<string | null> {
	const receipt =
		input.sourceEventId && model.bookkeepingReflectionIdentity
			? {
					...input,
					id: input.sourceEventId,
					phase,
					inputKey: await sourceKey([
						JSON.stringify({
							version: 1,
							model: model.bookkeepingReflectionIdentity[phase],
							systemPrompt,
							repository: input.repository,
							turn: input.turn,
							activity: input.activity,
							sourceAt: input.sourceAt,
						}),
					]),
				}
			: null;
	if (receipt) {
		const saved = await getAgentSessionInferenceReflection(db, receipt);
		if (saved !== null && reusable(saved)) {
			writeInferenceDiagnostic(() =>
				console.info({
					event: "agent_session.inference_reused",
					surface: `agent-session-request-${phase}`,
					reason: "same_event_input",
				}),
			);
			return saved;
		}
	}
	const raw = await reflect();
	if (receipt && raw !== null && reusable(raw))
		await writeReceipt(() =>
			recordAgentSessionInferenceReflection(db, {
				...receipt,
				response: raw,
			}),
		);
	return raw;
}
