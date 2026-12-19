import type {
	LedgerLesson,
	LedgerLessonSource,
	LedgerRowRef,
} from "@tedix/context-core/request-ledger";
import type { SessionScope } from "./agent-session-ledger-scope";
import type { LedgerInferenceGateInput } from "./ledger-inference-gate";

export interface LedgerCheck {
	ref: string;
	request: string;
	status: "done" | "dropped_risk";
	evidence: string;
	userReply?: boolean;
}

export interface LedgerModel {
	(system: string, prompt: string, surface: string): Promise<string | null>;
	/** Session whose event is being processed; set per event, read per call. */
	session?: { harness: string; sessionKey: string };
	routeProjects?: boolean;
	enqueueFilings?: (owner: {
		organizationId: string;
		userId: string;
	}) => Promise<void>;
	chooseProject?: (input: {
		context: string;
		projectIds: string[];
		workItemIds: string[];
	}) => Promise<{
		projectId: string;
		confidence: number;
		workItemId?: string | null;
		actionable: boolean;
	}>;
	extractObligations?: (
		rows: LedgerRowRef[],
		turn: string,
		userMessage: string,
	) => Promise<string | null>;
	reflectReplies?: (
		rows: LedgerRowRef[],
		message: string,
		previousTurn?: string | null,
	) => Promise<string | null>;
	verify?: (
		checks: LedgerCheck[],
		source: string,
	) => Promise<ReadonlySet<string>>;
	reflectLessons?: (
		sources: readonly LedgerLessonSource[],
	) => Promise<string | null>;
	bookkeepingReflectionIdentity?: { status: string; intake: string };
	lessonReflectionIdentity?: { model: string; systemPrompt: string };
	skipInference?: (input: LedgerInferenceGateInput) => Promise<boolean>;
	learn?: (
		lessons: LedgerLesson[],
		scope: SessionScope & { sourceAt: string; repository: string | null },
	) => Promise<void>;
}

export interface LedgerProcessingModel extends LedgerModel {
	extractObligations: NonNullable<LedgerModel["extractObligations"]>;
	reflectLessons: NonNullable<LedgerModel["reflectLessons"]>;
}
