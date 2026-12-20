import { parseArgs } from "node:util";

const gatewayNeedle =
	"mcp_grant_timing|resolveSessionAuth|recordVerifiedMcpExecution|recordPolicyToolApproval|/audit/createEvent|/audit/createTelemetryBatch";

export const usage =
	"Usage: bun run logs -- [--service <name>] [--needle <text>] [--gateway] [--trace <id>] [--since <20m|ISO>] [--until <ISO>] [--limit <1-1000>]";

// Operators use the short Worker names; Cloudflare records the deployed ones.
const deployedServices: Record<string, string> = {
	"tedi-runtime": "tedix-tedi-runtime",
	"workspace-do": "tedix-workspace-do",
	api: "tedix-api",
	mcp: "tedix-mcp",
	os: "tedix-os",
};

export function wantsHelp(args: string[]) {
	return args.some((arg) => arg === "--help" || arg === "-h");
}

export function buildQuery(args: string[], now = Date.now()) {
	const { values } = parseArgs({
		args: args[0] === "--" ? args.slice(1) : args,
		options: {
			service: { type: "string" },
			needle: { type: "string" },
			trace: { type: "string" },
			since: { type: "string", default: "20m" },
			until: { type: "string" },
			limit: { type: "string", default: "100" },
			gateway: { type: "boolean" },
		},
	});
	const duration = /^(\d+)(s|m|h|d)$/.exec(values.since!);
	const to = values.until ? Date.parse(values.until) : now;
	const from = duration
		? to -
			Number(duration[1]) *
				{ s: 1000, m: 60000, h: 3600000, d: 86400000 }[duration[2]!]!
		: Date.parse(values.since!);
	const limit = Number(values.limit);
	if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to)
		throw new Error(
			"Use --since 20m or an ISO timestamp before --until (default: now).",
		);
	if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
		throw new Error("--limit must be an integer from 1 to 1000.");
	const service = values.service
		? (deployedServices[values.service] ?? values.service)
		: undefined;
	const filters = [];
	for (const [key, value] of [
		["$metadata.service", service],
		["$metadata.traceId", values.trace],
	] as const) {
		if (value) filters.push({ key, value, operation: "eq", type: "string" });
	}
	const query = {
		queryId: "local-worker-logs",
		view: "events",
		preview: true,
		limit,
		timeframe: { from, to },
		parameters: {
			datasets: ["cloudflare-workers"],
			filters,
			...(values.needle || values.gateway
				? {
						needle: {
							value: values.gateway ? gatewayNeedle : values.needle,
							isRegex: !!values.gateway,
						},
					}
				: {}),
		},
	};
	// Cloudflare accepts one full-text needle per query.
	return {
		query,
		service,
		gatewayText: values.gateway ? values.needle : undefined,
	};
}

export function filterGatewayEvents<T>(events: T[], text: string | undefined) {
	if (!text) return events;
	const needle = text.toLowerCase();
	const matches = (value: unknown): boolean => {
		if (typeof value === "string") return value.toLowerCase().includes(needle);
		if (value && typeof value === "object")
			return Object.values(value).some(matches);
		return false;
	};
	return events.filter(matches);
}

type LogEvent = {
	timestamp: number;
	source?: Record<string, unknown>;
	$metadata?: { service?: string; traceId?: string; requestId?: string };
	$workers?: {
		wallTimeMs?: number;
		cpuTimeMs?: number;
		outcome?: string;
		event?: { response?: { status?: number } };
	};
};

// Cloudflare records the alarm time on the invocation and the thrown error
// on a separate event. Never borrow an exception from a sibling request.
function requestKey({ $metadata: meta }: LogEvent) {
	return meta?.service && meta.traceId && meta.requestId
		? JSON.stringify([meta.service, meta.traceId, meta.requestId])
		: undefined;
}

type WorkerError = { errorName: string; errorMessage: string };

function workerErrors(events: LogEvent[]) {
	const errors = new Map<string, WorkerError>();
	for (const event of events) {
		const key = requestKey(event);
		const exception = event.source?.exception;
		const message = event.source?.message;
		if (
			key &&
			typeof message === "string" &&
			exception &&
			typeof exception === "object" &&
			"name" in exception &&
			typeof exception.name === "string" &&
			"timestamp" in exception
		) {
			errors.set(key, {
				errorName: exception.name,
				errorMessage: message.replace(/\x1b\[[0-9;]*m/g, ""),
			});
		}
	}
	return errors;
}

export function compactRow(event: LogEvent, error?: WorkerError) {
	const source = event.source ?? {};
	const timing = Object.fromEntries(
		Object.entries(source).filter(
			([key, value]) => typeof value === "number" && /(?:Ms|_ms)$/.test(key),
		),
	);
	return JSON.stringify({
		time: new Date(event.timestamp).toISOString(),
		service: event.$metadata?.service,
		trace: event.$metadata?.traceId,
		request: event.$metadata?.requestId,
		event: source.event ?? source._tr ?? source.eventType,
		level: source.level,
		outcome: source.outcome,
		...(source.message === "commitment.wake.receipt"
			? {
					id: source.id,
					dueAt: source.dueAt,
					reason: source.reason,
					busy: source.busy,
					runStateUnavailable: source.runStateUnavailable,
					distinctDeferredWakes: source.distinctDeferredWakes,
				}
			: {}),
		...(source.message === "Cloudflare usage refresh failed"
			? { errorClass: source.errorClass, status: source.status }
			: {}),
		...(source.message === "commitment.wake.queued"
			? { wakeIds: source.wakeIds }
			: {}),
		...(source.message === "Portable WebMCP profile tools were rejected"
			? {
					installationId: source.installationId,
					profileRevision: source.profileRevision,
					rejected: source.rejected,
				}
			: {}),
		...(source.message === "[decision-graph] graph read failed; using D1 only"
			? {
					reach: source.reach,
					communities: source.communities,
					reason: source.reason,
				}
			: {}),
		...(source.event === "request_auto_filing_row_failed" ||
		source.event === "request_auto_filing_row_pending"
			? {
					organizationId: source.organizationId,
					requestId: source.requestId,
					exception: source.exception,
					reason: source.reason,
				}
			: {}),
		...(source.event === "output_editor_upgrade_failed" ||
		source.event === "output_editor_upgrade_refused" ||
		source.event === "output_editor_attach_failed"
			? {
					organizationId: source.organizationId,
					gadgetId: source.gadgetId,
					outputId: source.outputId,
					code: source.code,
					exception: source.exception,
				}
			: {}),
		...(source.event === "tool_execution.handler_failed"
			? { reason: source.reason }
			: {}),
		...(source.event === "agent_session_events.attempt_failed"
			? {
					eventId: source.eventId,
					kind: source.kind,
					harness: source.harness,
					bodyBytes: source.bodyBytes,
					reason: source.reason,
				}
			: {}),
		...(source._tr === "ledger_delivery_blocked"
			? { reason: source.reason }
			: {}),
		...(source.event === "tedi.facet.budget_stopped"
			? {
					reason: source.reason,
					budgetName: source.budgetName,
					surface: source.surface,
				}
			: {}),
		...(typeof source.event === "string" &&
		source.event.startsWith("decision_card_face.")
			? {
					reason: source.reason,
					checks: source.checks,
					cardType: source.cardType,
					model: source.model,
					promptChars: source.promptChars,
					fingerprint: source.fingerprint,
					generationAttempt: source.generationAttempt,
				}
			: {}),
		...(source.message === "commitment.wake.failed"
			? {
					step: source.step,
					failures: source.failures,
					cause: source.cause,
				}
			: {}),
		...(typeof source.message === "string" &&
		source.message.startsWith("[App Catalog Sync]")
			? { exception: source.exception }
			: {}),
		...(typeof source.event === "string" &&
		source.event.startsWith("gateway_change_record_queue.")
			? {
					changeRecordId: source.changeRecordId,
					deliveryAttempt: source.deliveryAttempt,
					consumerRevision: source.consumerRevision,
					exception: source.exception,
					messageClass: source.messageClass,
					causeChain: source.causeChain,
				}
			: {}),
		...(typeof source.message === "string" &&
		source.message.startsWith("capnweb session ")
			? {
					stage: source.stage,
					errorClass: source.errorClass,
					closeCode: source.closeCode,
					exception: source.exception,
				}
			: {}),
		...(source.event === "mcp_client.sync_connect_failed"
			? { serverId: source.serverId, errorName: source.errorName }
			: {}),
		...(source.event === "aggregate.prefetch_failed"
			? { reason: source.reason, appCount: source.appCount }
			: {}),
		...(source.event === "aggregate.source_resolution_failed"
			? { reason: source.reason, step: source.step, appSlug: source.appSlug }
			: {}),
		...(source.event === "jwt.validation_failed"
			? {
					reason: source.reason,
					client: source.client,
					cliVersion: source.cliVersion,
				}
			: {}),
		...(source.event === "work_interaction.refused"
			? {
					callerType: source.callerType,
					reason: source.reason,
					callerRelation: source.callerRelation,
					idSource: source.idSource,
				}
			: {}),
		...(source.event === "auth.claims_audit"
			? {
					surface: source.surface,
					expectedAudiences: source.expectedAudiences,
					// Cloudflare can omit an empty array from the log record.
					actualAudiences:
						source.actualAudiences ??
						(source.missingAudienceClaim === true ? [] : undefined),
					expectedIssuer: source.expectedIssuer,
					actualIssuer: source.actualIssuer,
					wouldRejectAudience: source.wouldRejectAudience,
					wouldRejectIssuer: source.wouldRejectIssuer,
					wouldReject: source.wouldReject,
					passedOnlyViaProjectId: source.passedOnlyViaProjectId,
					missingAudienceClaim: source.missingAudienceClaim,
					repeats: source.repeats,
				}
			: {}),
		...(source.message === "commitment.wake.receipt" ||
		source.message === "commitment.wake.catchup"
			? {
					id: source.id,
					dueAt: source.dueAt,
					scheduledTime: source.scheduledTime,
					remindersClosed: source.remindersClosed,
					observed: source.observed,
					dispatched: source.dispatched,
					deduplicated: source.deduplicated,
					deferred: source.deferred,
					runStateUnavailable: source.runStateUnavailable,
					retried: source.retried,
					failed: source.failed,
					windowsSkippedMaxAge: source.windowsSkippedMaxAge,
					windowsProcessed: source.windowsProcessed,
					budgetExhausted: source.budgetExhausted,
				}
			: {}),
		phase: source.phase,
		...(source.event === "agent_scorecard_read" ? { rows: source.rows } : {}),
		...(source.event === "aggregate.l2_read_timeout"
			? { reason: source.reason, payloadBytes: source.payloadBytes }
			: {}),
		status: source.status,
		procedure: source.procedure,
		...(source.event === "step_budget.exceeded" ||
		source.event === "cache_read.completed" ||
		source.event === "attempt_timeout"
			? { step: source.step }
			: {}),
		...(source.event === "attempt_timeout"
			? { resourceKey: source.resourceKey, attempt: source.attempt }
			: {}),
		...(source.event === "skill_cache.payload_measured"
			? {
					organizationId: source.organizationId,
					appCount: source.appCount,
					payloadBytes: source.payloadBytes,
				}
			: {}),
		...(source.event === "jev.skill_ranking_failed" ||
		source.event === "jev.skill_ranking_invalid"
			? {
					reason: source.reason,
					exception: source.exception,
					elapsedMs: source.elapsedMs,
					returned: source.returned,
					expected: source.expected,
				}
			: {}),
		...(source.event === "tedi.context.addenda"
			? {
					blocks: Array.isArray(source.blocks)
						? source.blocks.map(
								(block: { name?: string; durationMs?: number }) =>
									`${block.name}:${block.durationMs}`,
							)
						: undefined,
				}
			: {}),
		...(source.event === "d1.retention.call_cost_settlement"
			? {
					runId: source.runId,
					observationId: source.observationId,
					build: source.build,
					cutoff: source.cutoff,
					policyMode: source.policyMode,
					policyProblem: source.policyProblem,
					scannedRows: source.scannedRows,
					scanLimit: source.scanLimit,
					coverageComplete: source.coverageComplete,
					scanAfterSha256: source.scanAfterSha256,
					nextCursorSha256: source.nextCursorSha256,
					rows: source.rows,
				}
			: {}),
		...(source._tr === "mcp_grant_timing"
			? {
					d1: source.d1,
					organizations: source.organizations,
					explicit_target: source.explicit_target,
					snapshot_reads: source.snapshot_reads,
					snapshot_cache: source.snapshot_cache,
					memberships_loaded: source.memberships_loaded,
					broad_fallback: source.broad_fallback,
				}
			: {}),
		// Procedure failures include an allowlisted message and redacted causes.
		...(source.event === "tedix.api.procedure"
			? {
					messageClass: source.messageClass,
					errorName: source.name,
					errorMessage: source.errorMessage,
					code: source.code,
					reason: source.reason,
					reasonDetail: source.reasonDetail,
					workItemId: source.workItemId,
					conflict: source.conflict,
					update: source.update,
					sqlState: source.sqlState,
					messageChars:
						typeof source.message === "object" && source.message
							? (source.message as { chars?: unknown }).chars
							: undefined,
					causeChain: source.causeChain,
					validationIssues: source.validationIssues,
				}
			: {}),
		...(source.event === "tedi.context.request"
			? {
					runId: source.runId,
					stepNumber: source.stepNumber,
					providerAttemptId: source.providerAttemptId,
					systemPrefixKey: source.systemPrefixKey,
					systemPrefixBytes: source.systemPrefixBytes,
					estimatedSystemTokens: source.estimatedSystemTokens,
					estimatedConversationTokens: source.estimatedConversationTokens,
					estimatedToolTokens: source.estimatedToolTokens,
					toolCount: source.toolCount,
				}
			: {}),
		...(source.event === "tedi.context.usage"
			? {
					runId: source.runId,
					stepNumber: source.stepNumber,
					providerAttemptId: source.providerAttemptId,
					inputTokens: source.inputTokens,
					cacheReadTokens: source.cacheReadTokens,
				}
			: {}),
		...(source.event === "db.query.slow"
			? {
					operation: source.operation,
					sqlShape: source.sqlShape,
				}
			: {}),
		...(source.event === "core_store_scope"
			? {
					label: source.label,
					queries: source.queries,
					connectHedges: source.connectHedges,
					slowestStatement: source.slowestStatement,
				}
			: {}),
		...(source.event === "db.query.failed" ||
		source.event === "db.query.budget_exceeded"
			? {
					operation: source.operation,
					procedure: source.procedure,
					query: source.query,
					sqlState: source.sqlState,
					dbCode: source.dbCode,
					dbMessage: source.dbMessage,
					errorName: source.errorName,
					driverCode: source.driverCode,
					attempt: source.attempt,
					timedOut: source.timedOut,
					parameter: source.parameter,
					column: source.column,
				}
			: {}),
		...(source.event === "tool_call.slow" ||
		source.event === "tool_call.pre_tool_deadline"
			? {
					phaseMs: source.phaseMs,
					apiPhaseMs: source.apiPhaseMs,
					stepMs: source.stepMs,
					markMs: source.markMs,
					slowestStep: source.slowestStep,
				}
			: {}),
		...(typeof source.dispatchFailure === "string"
			? {
					dispatchFailure: source.dispatchFailure,
					phase: source.phase,
					receipt: source.receipt,
					journalStage:
						source.dispatchFailure === "journal_write_failed"
							? source.stage
							: undefined,
					journalException:
						source.dispatchFailure === "journal_write_failed"
							? source.exception
							: undefined,
					changedFields: source.changedFields,
				}
			: {}),
		...(Array.isArray(source.invalidFields)
			? { invalidFields: source.invalidFields }
			: {}),
		...(typeof source.statusLookup === "string"
			? { statusLookup: source.statusLookup }
			: {}),
		workerOutcome: event.$workers?.outcome,
		...error,
		...(source.event === "tedi.pi.report"
			? { reportType: source.reportType, sqlState: source.sqlState }
			: {}),
		...(source.component === "tedi-runtime"
			? {
					...(typeof source.errorName === "string"
						? { errorName: source.errorName }
						: {}),
					stage: source.stage,
					exceptionNames: source.exceptionNames,
					messageClass: source.messageClass,
				}
			: {}),
		...(source.event === "tedi.runtime.storage_reset"
			? {
					doClass: source.doClass,
					entry: source.entry,
					objectId: source.objectId,
					tediId: source.tediId,
					slug: source.slug,
					facetName: source.facetName,
					reference: source.reference,
				}
			: {}),
		...(source.component === "tedi-runtime-context"
			? {
					source: source.source,
					operation: source.operation,
					block: source.block,
					exceptionType: (source.exception as { type?: string } | undefined)
						?.type,
					messageClass: source.messageClass,
				}
			: {}),
		...(typeof source.component === "string" &&
		source.component.startsWith("mcp.")
			? { errorClass: source.errorClass, messageClass: source.messageClass }
			: {}),
		...(source.event === "tedix.api.error" || source.event === "tedix.mcp.error"
			? {
					httpStatus:
						source.httpStatus ?? event.$workers?.event?.response?.status,
					method: source.method,
					path: source.path,
					route: source.route,
					mcpMethod:
						source.event === "tedix.mcp.error" ? source.mcpMethod : undefined,
					grantReason:
						source.event === "tedix.mcp.error" ? source.grantReason : undefined,
					grantPath:
						source.event === "tedix.mcp.error" ? source.grantPath : undefined,
					reason:
						source.event === "tedix.mcp.error" ? source.reason : undefined,
					serverHost:
						source.event === "tedix.mcp.error" ? source.serverHost : undefined,
				}
			: { httpStatus: event.$workers?.event?.response?.status }),
		message:
			event.$workers?.outcome === "exception" && error
				? error.errorMessage
				: typeof source.message === "string"
					? source.message.replace(/\x1b\[[0-9;]*m/g, "")
					: undefined,
		tool: source.toolName ?? source.tool,
		...timing,
		wallTimeMs: event.$workers?.wallTimeMs,
		cpuTimeMs: event.$workers?.cpuTimeMs,
	});
}

if (import.meta.main) {
	try {
		if (wantsHelp(Bun.argv.slice(2))) {
			console.log(usage);
			process.exit(0);
		}
		const { query, service, gatewayText } = buildQuery(Bun.argv.slice(2));
		console.error(`Service: ${service ?? "all Workers"}`);
		const child = Bun.spawn(
			["cf", "o11y", "telemetry", "query", "--body", JSON.stringify(query)],
			{
				stdout: "pipe",
				stderr: "inherit",
				env: process.env,
			},
		);
		const output = await new Response(child.stdout).text();
		if ((await child.exited) !== 0)
			throw new Error(
				"cf telemetry query failed; check the existing cf login and account selection.",
			);
		const result = JSON.parse(output);
		if (
			result.run?.status !== "COMPLETED" ||
			!Array.isArray(result.events?.events)
		)
			throw new Error("cf did not return a completed events query.");
		const events = filterGatewayEvents<LogEvent>(
			result.events.events,
			gatewayText,
		);
		const errors = workerErrors(events);
		for (const event of events) {
			const key = event.$workers?.outcome === "exception" && requestKey(event);
			console.log(compactRow(event, key ? errors.get(key) : undefined));
		}
		console.error(
			`${events.length} events; ${new Date(query.timeframe.from).toISOString()} to ${new Date(query.timeframe.to).toISOString()}`,
		);
		if (result.events.events.length >= query.limit)
			console.error(
				"Limit reached; narrow the window or raise --limit (max 1000). Results may be incomplete.",
			);
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	}
}
