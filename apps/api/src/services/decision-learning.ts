import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	listPersonalCardStyleRules,
	resolveCardStyleOwner,
} from "@tedix/db/queries/work-items/card-style-rules";
import type { DbClient } from "@tedix/db/client";
import {
	getDecisionLearningConfig,
	listDecisionLearningInputs,
} from "@tedix/db/queries/decision-learning-config";
import { listLearningInteractions } from "@tedix/db/queries/learning-interactions";
import type { DecisionLearningConfig } from "@tedix/api-contract/schemas/decision-learning";
import {
	learnDecisions,
	draftLearningContext,
} from "@tedix/api-contract/utils/decision-learning";
import {
	AGENT_LESSON_TOPIC_PREFIX,
	LessonTriggersSchema,
} from "@tedix/api-contract/schemas/agent-session-lessons";

const scopedLearningConfigs = new WeakMap<
	DbClient,
	Map<string, DecisionLearningConfig>
>();

/** Reuse an already-loaded org learning config within one request's db scope. */
export async function withDecisionLearningConfig<T>(
	db: DbClient | undefined,
	organizationId: string,
	config: DecisionLearningConfig,
	fn: () => Promise<T>,
): Promise<T> {
	if (!db) return fn();
	let map = scopedLearningConfigs.get(db);
	if (!map) {
		map = new Map();
		scopedLearningConfigs.set(db, map);
	}
	const previous = map.get(organizationId);
	map.set(organizationId, config);
	try {
		return await fn();
	} finally {
		if (previous === undefined) map.delete(organizationId);
		else map.set(organizationId, previous);
	}
}

/** Caller must resolve the person from auth or the canonical artifact owner. */
export async function readDecisionLearning(
	db: DbClient,
	organizationId: string,
	personId: string | null,
	now = new Date(),
	personalOnly = false,
) {
	const config =
		scopedLearningConfigs.get(db)?.get(organizationId) ??
		(await getDecisionLearningConfig(db, organizationId));
	if (!config.enabled)
		return learnDecisions({
			organizationId,
			personId,
			config,
			events: personId
				? await listLearningInteractions(db, {
						organizationId,
						personalScopeId: personId,
						surfaces: ["decision_deck_action", "decision_deck"],
						limit: config.historyLimit,
					})
				: [],
			now,
		});
	const { events, lessons: facts } = await listDecisionLearningInputs(db, {
		organizationId,
		personalScopeId: personId,
		historyLimit: config.historyLimit,
		lessonTopicPrefix: AGENT_LESSON_TOPIC_PREFIX,
		personalOnly,
		lessonLimit: 50,
	});
	return learnDecisions({
		organizationId,
		personId,
		config,
		events: personalOnly
			? events.filter(
					(event) =>
						event.scopeKind === "personal" && event.scopeId === personId,
				)
			: events,
		now,
		lessons: facts.map((f) => ({
			id: f.id,
			text: f.content.slice(0, 2000),
			triggers: LessonTriggersSchema.safeParse(
				typeof f.metadata?.learningFeed === "object" &&
					f.metadata.learningFeed &&
					!Array.isArray(f.metadata.learningFeed)
					? f.metadata.learningFeed.triggers
					: undefined,
			).data,
			classId:
				typeof f.metadata?.decisionClass === "string"
					? f.metadata.decisionClass
					: null,
		})),
	});
}
export type DraftPreferenceBase = {
	model: Awaited<ReturnType<typeof readDecisionLearning>>;
	rules: Awaited<ReturnType<typeof listPersonalCardStyleRules>>;
};

export async function loadDraftPreferenceBase(
	db: DbClient,
	organizationId: string,
	personId: string | null,
): Promise<DraftPreferenceBase | null> {
	try {
		const owner = personId
			? await resolveCardStyleOwner(db, organizationId, personId)
			: null;
		const [model, rules] = await Promise.all([
			readDecisionLearning(db, organizationId, owner, new Date(), true),
			owner ? listPersonalCardStyleRules(db, organizationId, owner) : [],
		]);
		return { model, rules };
	} catch (error) {
		console.warn("[decision-learning] writing context unavailable", {
			exception: safeExceptionTopology(error),
		});
		return null;
	}
}

export function formatDraftPreferences(
	base: DraftPreferenceBase | null,
	classId?: string,
): string {
	if (!base) return "";
	try {
		const learned = draftLearningContext(base.model, classId);
		if (!base.rules.length) return learned;
		const context: {
			purpose?: string;
			preferences?: unknown[];
			lessons?: Array<{ id: string; text: string; classId: string | null }>;
		} = learned
			? JSON.parse(learned)
			: {
					purpose:
						"Personal writing preferences; style only. Preserve facts, recipients, consent and authority.",
					preferences: [],
					lessons: [],
				};
		context.lessons = [
			...(context.lessons ?? []),
			...base.rules
				.filter(
					(rule) => !context.lessons?.some((lesson) => lesson.id === rule.id),
				)
				.map((rule) => ({
					id: rule.id,
					text: rule.content,
					classId: null,
				})),
		];
		return JSON.stringify(context);
	} catch (error) {
		console.warn("[decision-learning] writing context unavailable", {
			exception: safeExceptionTopology(error),
		});
		return "";
	}
}

export async function readDraftPreferences(
	db: DbClient,
	organizationId: string,
	personId: string | null,
	classId?: string,
) {
	const base = await loadDraftPreferenceBase(db, organizationId, personId);
	return formatDraftPreferences(base, classId);
}
