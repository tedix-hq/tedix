import { HomeSubmissionUnresolvedError } from "./home-submission";
import type {
	ApprovalPromptState,
	QuestionPromptState,
	SessionPickerItem,
	SessionPickerState,
} from "./ink-repl-types";

type ActivePrompt =
	| { kind: "session"; value: SessionPickerState }
	| { kind: "approval"; value: ApprovalPromptState }
	| { kind: "question"; value: QuestionPromptState };

export interface InkPromptResolvers {
	resolveApproval?: (input: {
		homeRunId: string;
		decision: "approve" | "reject";
		rememberForSession: boolean;
		scope: string;
		targetLabel: string;
	}) => Promise<void>;
	resolveQuestion?: (answer: string, onAccepted: () => void) => Promise<void>;
}

/** Keeps one input owner and handles its responses and dismissal. */
export class InkBridgePrompts {
	#activePrompt: ActivePrompt | null = null;
	readonly #resolveApproval: NonNullable<InkPromptResolvers["resolveApproval"]>;
	readonly #resolveQuestion: NonNullable<InkPromptResolvers["resolveQuestion"]>;

	constructor(
		resolvers: InkPromptResolvers,
		private readonly effects: {
			publish: () => void;
			commitLines: (speaker: string, lines: string[]) => void;
			resumeSession: (conversationId: string) => Promise<unknown>;
		},
	) {
		this.#resolveApproval =
			resolvers.resolveApproval ??
			(async () => {
				throw new Error("Approval resolution is unavailable");
			});
		this.#resolveQuestion =
			resolvers.resolveQuestion ??
			(async () => {
				throw new Error("Question resolution is unavailable");
			});
	}

	get state() {
		const prompt = this.#activePrompt;
		return {
			sessionPicker: prompt?.kind === "session" ? prompt.value : null,
			approvalPrompt: prompt?.kind === "approval" ? prompt.value : null,
			questionPrompt: prompt?.kind === "question" ? prompt.value : null,
		};
	}

	showSessionPicker(
		items: SessionPickerItem[],
		currentConversationId: string,
	): void {
		this.#activePrompt = {
			kind: "session",
			value: { items, currentConversationId },
		};
		this.effects.publish();
	}

	dismissSessionPicker(): void {
		if (this.#activePrompt?.kind !== "session") return;
		this.#activePrompt = null;
		this.effects.publish();
	}

	async selectSession(conversationId: string): Promise<void> {
		if (
			this.#activePrompt?.kind !== "session" ||
			!this.#activePrompt.value.items.some((item) => item.id === conversationId)
		) {
			return;
		}
		this.#activePrompt = null;
		this.effects.publish();
		try {
			await this.effects.resumeSession(conversationId);
		} catch (error) {
			this.effects.commitLines("error", [
				`Couldn't resume session — ${error instanceof Error ? error.message : String(error)}`,
			]);
		}
	}

	showApproval(prompt: Omit<ApprovalPromptState, "resolving">): void {
		this.#activePrompt = {
			kind: "approval",
			value: { ...prompt, resolving: false },
		};
		this.effects.publish();
	}

	dismissApproval(): void {
		const prompt =
			this.#activePrompt?.kind === "approval" ? this.#activePrompt.value : null;
		if (!prompt || prompt.resolving) return;
		const { targetLabel, homeRunId } = prompt;
		this.#activePrompt = null;
		this.effects.commitLines("system", [
			`${targetLabel} approval left pending. Resolve with /approve ${homeRunId} or /reject ${homeRunId}.`,
		]);
	}

	async respondApproval(
		decision: "approve" | "reject",
		rememberForSession: boolean,
	): Promise<void> {
		const prompt =
			this.#activePrompt?.kind === "approval" ? this.#activePrompt.value : null;
		if (!prompt || prompt.resolving) return;
		const resolving: ActivePrompt = {
			kind: "approval",
			value: { ...prompt, resolving: true },
		};
		this.#activePrompt = resolving;
		this.effects.publish();
		try {
			await this.#resolveApproval({
				homeRunId: prompt.homeRunId,
				decision,
				rememberForSession,
				scope: prompt.scope,
				targetLabel: prompt.targetLabel,
			});
			// A later prompt may have arrived while the request was in flight.
			if (this.#activePrompt === resolving) this.#activePrompt = null;
			this.effects.commitLines("system", [
				decision === "approve"
					? `${prompt.targetLabel} approved${rememberForSession ? " for this session" : ""}. Dispatching…`
					: `${prompt.targetLabel} delegation rejected.`,
			]);
		} catch (error) {
			const ownsPrompt = this.#activePrompt === resolving;
			if (ownsPrompt) {
				this.#activePrompt = { kind: "approval", value: prompt };
			}
			this.effects.commitLines(ownsPrompt ? "error" : "system", [
				`Approval failed for ${prompt.targetLabel} (${prompt.homeRunId}) — ${error instanceof Error ? error.message : String(error)}`,
			]);
		}
	}

	showQuestion(prompt: Omit<QuestionPromptState, "resolving">): void {
		this.#activePrompt = {
			kind: "question",
			value: { ...prompt, resolving: false },
		};
		this.effects.publish();
	}

	dismissQuestion(): void {
		const prompt =
			this.#activePrompt?.kind === "question" ? this.#activePrompt.value : null;
		if (!prompt || prompt.resolving) return;
		this.#activePrompt = null;
		this.effects.commitLines("kernel", prompt.prompt.split("\n"));
		this.effects.commitLines("system", [
			"Question left unanswered. Your next message can answer it.",
		]);
	}

	async respondQuestion(answer: string): Promise<void> {
		const prompt =
			this.#activePrompt?.kind === "question" ? this.#activePrompt.value : null;
		const trimmed = answer.trim();
		if (!prompt || prompt.resolving || !trimmed) return;
		const resolving: ActivePrompt = {
			kind: "question",
			value: { ...prompt, resolving: true },
		};
		this.#activePrompt = resolving;
		this.effects.publish();
		try {
			await this.#resolveQuestion(trimmed, () => {
				if (this.#activePrompt === resolving) this.#activePrompt = null;
				this.effects.commitLines("kernel", prompt.prompt.split("\n"));
				this.effects.commitLines("you", trimmed.split("\n"));
			});
		} catch (error) {
			const ownsPrompt = this.#activePrompt === resolving;
			if (ownsPrompt) {
				this.#activePrompt = { kind: "question", value: prompt };
			}
			const message = error instanceof Error ? error.message : String(error);
			this.effects.commitLines(ownsPrompt ? "error" : "system", [
				error instanceof HomeSubmissionUnresolvedError
					? message
					: `Couldn't send that answer — ${message}.${ownsPrompt ? " Edit it and try again." : ""}`,
			]);
		}
	}
}
