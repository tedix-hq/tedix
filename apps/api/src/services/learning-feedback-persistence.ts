import type {
	LearningFeedbackAttribution,
	LearningFeedbackMeasurement,
	LearningInteractionEvent,
} from "@tedix/api-contract/schemas/learning-feedback";
import {
	attributeLearningFeedback as attributeLearningFeedbackRows,
	getLearningAttributionById as getLearningAttributionRowById,
	getLearningAttributionsForEvents as getLearningAttributionRowsForEvents,
} from "@tedix/db/queries/learning-attribution";
import {
	getLearningImprovementProposal as getLearningImprovementProposalRow,
	listLearningImprovementProposals as listLearningImprovementProposalRows,
	proposeLearningImprovement as proposeLearningImprovementRow,
	updateLearningImprovementProposal as updateLearningImprovementProposalRow,
} from "@tedix/db/queries/learning-feedback";
import {
	getLearningInteractionsByIds as getLearningInteractionRowsByIds,
	listLearningInteractions as listLearningInteractionRows,
	recordLearningInteraction as recordLearningInteractionRow,
} from "@tedix/db/queries/learning-interactions";
import {
	getLearningMeasurementsByIds as getLearningMeasurementRowsByIds,
	recordLearningMeasurement as recordLearningMeasurementRow,
} from "@tedix/db/queries/learning-measurements";
import type { LearningInteractionEventRow } from "@tedix/db/schema/learning-feedback";
import type {
	LearningFeedbackAttributionRow,
	LearningFeedbackMeasurementRow,
} from "@tedix/db/schema/learning-feedback-measurements";

function learningInteractionRowToContract(
	row: LearningInteractionEventRow,
): LearningInteractionEvent {
	return { ...row, metadata: row.metadata ?? null };
}

function learningAttributionRowToContract(
	row: LearningFeedbackAttributionRow,
): LearningFeedbackAttribution {
	return { ...row, metadata: row.metadata ?? null };
}

function learningMeasurementRowToContract(
	row: LearningFeedbackMeasurementRow,
): LearningFeedbackMeasurement {
	return { ...row, metadata: row.metadata ?? null };
}

export async function recordLearningInteraction(
	...args: Parameters<typeof recordLearningInteractionRow>
) {
	const result = await recordLearningInteractionRow(...args);
	return { ...result, event: learningInteractionRowToContract(result.event) };
}

export async function listLearningInteractions(
	...args: Parameters<typeof listLearningInteractionRows>
) {
	return (await listLearningInteractionRows(...args)).map(
		learningInteractionRowToContract,
	);
}

export async function getLearningInteractionsByIds(
	...args: Parameters<typeof getLearningInteractionRowsByIds>
) {
	return (await getLearningInteractionRowsByIds(...args)).map(
		learningInteractionRowToContract,
	);
}

export async function attributeLearningFeedback(
	...args: Parameters<typeof attributeLearningFeedbackRows>
) {
	const result = await attributeLearningFeedbackRows(...args);
	return {
		...result,
		attributions: result.attributions.map(learningAttributionRowToContract),
	};
}

export async function getLearningAttributionById(
	...args: Parameters<typeof getLearningAttributionRowById>
) {
	const row = await getLearningAttributionRowById(...args);
	return row ? learningAttributionRowToContract(row) : null;
}

export async function getLearningAttributionsForEvents(
	...args: Parameters<typeof getLearningAttributionRowsForEvents>
) {
	return (await getLearningAttributionRowsForEvents(...args)).map(
		learningAttributionRowToContract,
	);
}

export async function getLearningMeasurementsByIds(
	...args: Parameters<typeof getLearningMeasurementRowsByIds>
) {
	return (await getLearningMeasurementRowsByIds(...args)).map(
		learningMeasurementRowToContract,
	);
}

export async function recordLearningMeasurement(
	...args: Parameters<typeof recordLearningMeasurementRow>
) {
	const result = await recordLearningMeasurementRow(...args);
	return {
		...result,
		measurement: learningMeasurementRowToContract(result.measurement),
	};
}

export async function proposeLearningImprovement(
	...args: Parameters<typeof proposeLearningImprovementRow>
) {
	return proposeLearningImprovementRow(...args);
}

export async function getLearningImprovementProposal(
	...args: Parameters<typeof getLearningImprovementProposalRow>
) {
	return getLearningImprovementProposalRow(...args);
}

export async function updateLearningImprovementProposal(
	...args: Parameters<typeof updateLearningImprovementProposalRow>
) {
	return updateLearningImprovementProposalRow(...args);
}

export async function listLearningImprovementProposals(
	...args: Parameters<typeof listLearningImprovementProposalRows>
) {
	return listLearningImprovementProposalRows(...args);
}
