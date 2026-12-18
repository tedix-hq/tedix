import { learningFeedbackOs } from "./learning-feedback-base";
import {
	cardContext,
	cardContextPrompt,
	configure,
	correct,
	getCalibration,
	getInstrumentation,
	model,
	recordExposure,
} from "./learning-feedback-decisions";
import {
	evaluateImprovement,
	listImprovements,
	proposeImprovement,
	reviewImprovement,
} from "./learning-feedback-improvements";
import {
	analyzeRecurringIssues,
	attributeFeedback,
	getSummary,
	listInteractions,
	recordDeckRoutings,
	recordInteraction,
	recordMeasurement,
} from "./learning-feedback-interactions";

export const learningFeedbackContractRouter = learningFeedbackOs.router({
	cardContextPrompt,
	cardContext,
	recordExposure,
	getCalibration,
	getInstrumentation,
	model,
	configure,
	correct,
	recordDeckRoutings,
	recordInteraction,
	listInteractions,
	attributeFeedback,
	recordMeasurement,
	getSummary,
	analyzeRecurringIssues,
	proposeImprovement,
	listImprovements,
	evaluateImprovement,
	reviewImprovement,
});
