import type { ContextSegmentId } from "@tedix/context-core/context-catalog";
import {
	type ExceptionTopology,
	exceptionTopology,
} from "@tedix/worker-kit/exception-topology";
import { billingPolicyDenialCode } from "./billing-policy-denial";
import { runtimeFailureClasses } from "./runtime-failure-classification";

type ContextFailureEvent =
	| "tedi.context.addendum_failed"
	| "tedi.context.source_failed"
	| "tedi.observer.azure_fallback";

type ContextSource =
	| "directives"
	| "brain_digest"
	| "skill_guidance"
	| "skill_retrieval"
	| "memory_recall"
	| "corpus_audit"
	| "brain_bridge";

type ContextOperation =
	| "load"
	| "cache"
	| "build"
	| "refresh"
	| "touch"
	| "query"
	| "persist_influence"
	| "emit_influence"
	| "record"
	| "check_influence"
	| "compile"
	| "audit"
	| "execute"
	| "queue";

/** Context and model failures may contain prompts, retrieved facts or tokens. */
export function logTediContextFailure(
	event: ContextFailureEvent,
	error: unknown,
	fields:
		| { block?: ContextSegmentId }
		| {
				source: ContextSource;
				operation: ContextOperation;
		  } = {},
	level: "warn" | "error" = "warn",
): void {
	console[level]({
		component: "tedi-runtime-context",
		event,
		...fields,
		exception: contextExceptionTopology(error),
		...runtimeFailureClasses(error),
	});
}

/** A billing refusal is named; it may arrive as a plain Error over DO RPC. */
function contextExceptionTopology(error: unknown): ExceptionTopology {
	const topology = exceptionTopology(error);
	return billingPolicyDenialCode(error)
		? { ...topology, type: "BillingAdmissionError" }
		: topology;
}

/** Source and operation are fixed code-owned labels, never tenant values. */
export function logTediSourceFailure(
	source: ContextSource,
	operation: ContextOperation,
	error: unknown,
	level: "warn" | "error" = "warn",
): void {
	logTediContextFailure(
		"tedi.context.source_failed",
		error,
		{
			source,
			operation,
		},
		level,
	);
}
