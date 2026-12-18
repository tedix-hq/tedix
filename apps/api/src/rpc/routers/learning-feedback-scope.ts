/** Actor, scope and access rules shared by the learning feedback procedures. */
import type {
	LearningScopeKind,
	LearningSubjectKind,
} from "@tedix/api-contract/schemas/learning-feedback";
import { LearningFeedbackIdempotencyConflictError } from "@tedix/db/queries/learning-feedback-errors";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { toJsonRecord } from "@tedix/db/utils/json";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

export function resolveLearningActor(
	context: Pick<
		BaseContext,
		| "authType"
		| "user"
		| "tediId"
		| "descopeUserId"
		| "serviceAccount"
		| "apiKey"
	>,
): {
	actorType: "user" | "tedi" | "service" | "api_key" | "unknown";
	actorId: string | null;
} {
	if (context.authType === "service-binding" && context.descopeUserId) {
		return { actorType: "user", actorId: context.descopeUserId };
	}
	if (context.authType === "user") {
		return {
			actorType: "user",
			actorId: typeof context.user?.sub === "string" ? context.user.sub : null,
		};
	}
	if (context.authType === "tedi") {
		return {
			actorType: "tedi",
			actorId: context.tediId ?? context.descopeUserId ?? null,
		};
	}
	if (context.authType === "apikey") {
		return { actorType: "api_key", actorId: context.apiKey?.id ?? null };
	}
	if (context.authType === "service-binding" || context.authType === "m2m") {
		return {
			actorType: "service",
			actorId: context.serviceAccount?.clientId ?? null,
		};
	}
	return { actorType: "unknown", actorId: null };
}

export function canAccessLearningEvent(
	actorId: string | null,
	event: { scopeKind: LearningScopeKind; scopeId: string },
): boolean {
	return event.scopeKind !== "personal" || event.scopeId === actorId;
}

export async function withIdempotencyConflict<T>(
	work: () => Promise<T>,
): Promise<T> {
	try {
		return await work();
	} catch (error) {
		if (error instanceof LearningFeedbackIdempotencyConflictError) {
			throw createError(ErrorCodes.CONFLICT, error.message);
		}
		throw error;
	}
}

export function resolveLearningScope(input: {
	kind: LearningScopeKind;
	requestedId?: string;
	organizationId: string;
	actorId: string | null;
	tediId?: string;
}): string {
	switch (input.kind) {
		case "personal":
			if (!input.actorId) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Personal learning scope requires an authenticated actor identity",
				);
			}
			return input.actorId;
		case "tedi":
			if (!input.tediId) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Tedi learning scope requires a tediId",
				);
			}
			if (input.requestedId && input.requestedId !== input.tediId) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Tedi learning scope id must match the selected tedi",
				);
			}
			return input.tediId;
		case "organization":
			return input.organizationId;
		case "project":
		case "workflow":
			if (!input.requestedId) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`${input.kind} learning scope requires an id`,
				);
			}
			return input.requestedId;
	}
}

export async function resolveAccessibleTediId(
	context: BaseContext,
	requestedTediId?: string,
): Promise<string | undefined> {
	const tediId = requestedTediId ?? context.tediId;
	if (!tediId) return undefined;
	if (context.tediId && context.tediId !== tediId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Cannot record feedback for another tedi",
		);
	}
	const tedi = await getTediByIdForOrganization(
		context.db,
		tediId,
		requireOrgId(context),
	);
	if (!tedi) throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	return tediId;
}

export function isHumanLearningReviewer(
	context: Pick<BaseContext, "authType" | "user">,
): boolean {
	return context.authType === "user" && Boolean(context.user?.sub);
}

export function learningScopeCanNominateSubject(input: {
	scopeKind: LearningScopeKind;
	scopeId: string;
	tediId: string | null;
	subjectKind: LearningSubjectKind;
	subjectId: string;
	actorType: ReturnType<typeof resolveLearningActor>["actorType"];
	actorId: string | null;
}): boolean {
	switch (input.scopeKind) {
		case "personal":
			return (
				input.actorType === "user" &&
				input.actorId === input.scopeId &&
				input.subjectKind === "memory_fact"
			);
		case "tedi":
			return input.tediId !== null && input.scopeId === input.tediId;
		case "workflow":
			return (
				input.subjectKind === "workflow" && input.subjectId === input.scopeId
			);
		case "organization":
			return input.actorType === "user";
		case "project":
			return false;
	}
}

export function requireLearningPerson(context: BaseContext) {
	const actor = resolveLearningActor(context);
	if (actor.actorType !== "user" || !actor.actorId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A person is required for their decision instrumentation",
		);
	return actor.actorId;
}

/** Clears server-owned learning markers from client-supplied metadata. */
export function clientLearningMetadata(
	metadata: Record<string, unknown> | undefined,
): ReturnType<typeof toJsonRecord> | undefined {
	return metadata === undefined
		? undefined
		: toJsonRecord({
				...metadata,
				preferenceSource: null,
				preferenceSentence: null,
				preferenceEvidenceEventId: null,
				learningCorrection: false,
				serverObserved: false,
			});
}
