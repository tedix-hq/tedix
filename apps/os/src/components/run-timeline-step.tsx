import { LoadingArea } from "@/components/loading-area";
import { useQuery } from "@tanstack/react-query";
import type { SkillWorkflowTimelineEvent } from "@tedix/api-contract/schemas/skill-run-schemas";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Surface } from "@/components/kumo/surface";
import { CodeBlock, CodeInline } from "@/components/kumo/code";
import {
	RunStepConversation,
	RunStepResult,
} from "@/components/run-step-result";
import { LinkedTediActivity } from "@/components/run-tedi-activity";
import {
	hasRedaction,
	matchedParentStep,
	parentStepCoordinates,
	presentStepResult,
	readableStepResult,
	stepConversation,
	stepRecord,
} from "@/lib/run-step-content";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import { Text } from "@/components/kumo/text";
import { workflowRunArtifactQueryOptions } from "@/lib/query-options/runs";
import {
	isReferenceCoordinate,
	outcomeLabel,
} from "@/components/run-timeline-style";
import { outputSample, parseRunReceipt } from "@/lib/run-timeline";
import { absoluteTime, formatDurationMs } from "@/lib/time";

export function RunTimelineStep({
	runId,
	event,
}: {
	runId: string;
	event: SkillWorkflowTimelineEvent;
}) {
	const receipt = useQuery({
		...workflowRunArtifactQueryOptions(runId, event.path),
		staleTime: 0,
		refetchOnMount: "always",
		retry: false,
	});
	const record = parseRunReceipt(receipt.data?.content);
	const request = stepRecord(record.request);
	const response = stepRecord(record.response);
	const parentCoordinates = parentStepCoordinates(event);
	const requiresParent =
		(event.kind === "mcp" || event.kind === "network") &&
		event.path.startsWith("epochs/");
	const childSensitive =
		record.sensitiveOutput === true ||
		hasRedaction(request) ||
		hasRedaction(response) ||
		hasRedaction(record.authorMetadata);
	const parentReceipt = useQuery({
		...workflowRunArtifactQueryOptions(runId, parentCoordinates?.path ?? ""),
		enabled:
			Boolean(parentCoordinates) &&
			!childSensitive &&
			!receipt.isPending &&
			!receipt.isError &&
			!receipt.isFetching,
		retry: false,
		staleTime: 0,
		refetchOnMount: "always",
	});
	const parentRecord = parseRunReceipt(parentReceipt.data?.content);
	const parentSensitive = Boolean(
		parentCoordinates &&
		parentReceipt.data &&
		!parentReceipt.isError &&
		!parentReceipt.isFetching &&
		(parentRecord.sensitiveOutput === true ||
			stepRecord(parentRecord.config).sensitive === "output" ||
			hasRedaction(parentRecord)),
	);
	const parentVerified = Boolean(
		parentCoordinates &&
		parentReceipt.data &&
		!parentReceipt.isError &&
		!parentReceipt.isFetching &&
		typeof parentRecord.sensitiveOutput === "boolean" &&
		matchedParentStep(event, record, parentRecord),
	);
	const parentUnavailable = Boolean(
		requiresParent && !childSensitive && !parentSensitive && !parentVerified,
	);
	const metadataMatchesAttempt =
		event.kind === "step" &&
		typeof event.attempt === "number" &&
		event.path.startsWith(`epochs/${event.executionEpoch}/steps/`) &&
		event.path.endsWith(`/${event.count}/attempts/${event.attempt}.json`) &&
		record.kind === "workflow_step_attempt" &&
		record.executionEpoch === event.executionEpoch &&
		record.attempt === event.attempt &&
		stepRecord(record.step).count === event.count;
	const authorMetadata = metadataMatchesAttempt
		? stepRecord(record.authorMetadata)
		: parentVerified && !parentSensitive
			? stepRecord(parentRecord.authorMetadata)
			: {};
	const declaredInputs = Array.isArray(authorMetadata.inputs)
		? authorMetadata.inputs
				.map(stepRecord)
				.filter((input) => typeof input.source === "string")
		: [];
	const declaredNext =
		typeof authorMetadata.usedNext === "string"
			? [authorMetadata.usedNext]
			: Array.isArray(authorMetadata.usedNext) &&
				  authorMetadata.usedNext.every((item) => typeof item === "string")
				? (authorMetadata.usedNext as string[])
				: [];
	const sensitive =
		childSensitive || parentSensitive || hasRedaction(authorMetadata);
	const restricted =
		sensitive || parentUnavailable || receipt.isError || receipt.isFetching;
	const outputPath =
		typeof record.outputArtifactPath === "string"
			? record.outputArtifactPath
			: "";
	const output = useQuery({
		...workflowRunArtifactQueryOptions(runId, outputPath),
		enabled: Boolean(outputPath) && !restricted,
		staleTime: 0,
		refetchOnMount: "always",
		retry: false,
	});
	const outputRecord = parseRunReceipt(output.data?.content);
	const outputHidden =
		restricted ||
		(Boolean(outputPath) && (output.isFetching || output.isError)) ||
		outputRecord.sensitiveOutput === true ||
		hasRedaction(outputRecord.value);
	// Output paths can be reused by retries; do not attribute a later attempt's value to this receipt.
	const mismatched = Boolean(
		output.data &&
		(typeof event.attempt !== "number" ||
			typeof outputRecord.stepCount !== "number" ||
			typeof outputRecord.attempt !== "number" ||
			typeof outputRecord.executionEpoch !== "number" ||
			outputRecord.stepCount !== event.count ||
			outputRecord.attempt !== event.attempt ||
			outputRecord.executionEpoch !== event.executionEpoch),
	);
	const value =
		outputHidden || mismatched
			? null
			: outputPath
				? outputRecord.value
				: (record.response ?? record.output ?? record.value);
	const sample = outputSample(value);
	const resultEnvelope = stepRecord(value);
	const previewOnly =
		resultEnvelope.truncated === true &&
		!("value" in resultEnvelope) &&
		typeof resultEnvelope.preview === "string";
	const preview = previewOnly ? (resultEnvelope.preview as string) : null;
	const technicalSample =
		preview === null
			? sample
			: preview.length > 64_000
				? `${preview.slice(0, 64_000)}\n… Saved preview shortened for display.`
				: preview;
	const result = readableStepResult(value);
	const presentedResult = presentStepResult(result);
	const awaitingAnswer = stepRecord(result).pending === true;
	const isTediMethod = event.kind === "mcp" && event.method === "run_tedi_turn";
	const isTediCall = isTediMethod && event.namespace === "tedi";
	const reference =
		outputHidden || mismatched || isTediMethod
			? null
			: stepConversation(value, record);
	const requestValue = restricted ? null : (request.value ?? request.preview);
	const requestSample = outputSample(requestValue);
	const requestFull =
		requestValue == null
			? null
			: typeof requestValue === "string"
				? requestValue
				: JSON.stringify(requestValue, null, 2);
	const error = restricted ? null : outputSample(record.error);
	return (
		<div className="grid min-w-0 gap-5 p-4 pt-0 sm:p-6 sm:pt-0">
			<div className="flex flex-wrap items-center gap-3">
				<Badge
					variant={
						event.outcome === "failure"
							? "error"
							: event.outcome === "pending"
								? "secondary"
								: "success"
					}
				>
					{awaitingAnswer ? "Request accepted" : outcomeLabel(event.outcome)}
				</Badge>
				<Text as="span" tone="secondary">
					{formatDurationMs(event.durationMs) ?? "Time not recorded"}
				</Text>
			</div>
			<MetricGrid columns={2} appearance="bounded">
				<MetricItem
					label="Started"
					value={
						event.startedAt ? absoluteTime(event.startedAt) : "Not recorded"
					}
				/>
				<MetricItem
					label="Finished"
					value={event.endedAt ? absoluteTime(event.endedAt) : "Not recorded"}
				/>
			</MetricGrid>
			{!receipt.isPending && !receipt.isError && !restricted && (
				<div className="grid gap-3">
					{(typeof authorMetadata.purpose === "string" ||
						declaredInputs.length > 0 ||
						declaredNext.length > 0) && (
						<Text as="p" tone="secondary">
							Purpose, sources and planned next steps are declared by the
							workflow author.
						</Text>
					)}
					<section>
						<Text as="h3" role="label" weight="medium">
							{parentCoordinates ? "Step purpose" : "Purpose"}
						</Text>
						{typeof authorMetadata.purpose === "string" ? (
							<RunStepResult value={authorMetadata.purpose} />
						) : (
							<Text as="p" tone="secondary">
								Not recorded
							</Text>
						)}
					</section>
					<section>
						<Text as="h3" role="label" weight="medium">
							{parentCoordinates ? "Step input sources" : "Input sources"}
						</Text>
						{declaredInputs.length > 0 ? (
							<ul className="m-0 grid gap-2 pl-5">
								{declaredInputs.map((input, index) => {
									const source = input.source as string;
									const candidate =
										typeof input.name === "string" && input.name.trim()
											? input.name
											: source;
									const label = isReferenceCoordinate(candidate)
										? "Source reference"
										: candidate;
									return (
										<li key={index}>
											{label}
											{source !== label &&
												!isReferenceCoordinate(source) &&
												` — ${source}`}
											{(typeof input.sourceRevision === "number" ||
												typeof input.sourceRevision === "string") &&
												(typeof input.sourceRevision === "string" &&
												isReferenceCoordinate(input.sourceRevision)
													? " · version recorded"
													: ` · version ${input.sourceRevision}`)}
										</li>
									);
								})}
							</ul>
						) : (
							<Text as="p" tone="secondary">
								Not recorded
							</Text>
						)}
					</section>
				</div>
			)}
			{requestSample !== null && (
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Recorded inputs and instructions
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<RunStepResult value={requestValue} />
						{requestFull && requestFull.length > 4000 && (
							<Collapsible>
								<CollapsibleDefaultTrigger>
									Show more saved input
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent>
									<CodeBlock code={requestFull.slice(0, 64000)} lang="json" />
									{requestFull.length > 64000 && (
										<Text as="p" tone="secondary">
											Only the first 64,000 characters are shown.
										</Text>
									)}
								</CollapsibleDefaultContent>
							</Collapsible>
						)}
						{request.truncated === true && (
							<Text as="p" tone="secondary">
								Only part of the request was saved here. The conversation may
								contain more.
							</Text>
						)}
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
			{!receipt.isPending &&
				!receipt.isError &&
				!parentUnavailable &&
				requestSample === null && (
					<Text as="p" tone="secondary">
						{sensitive
							? "Recorded input is hidden."
							: "No input or instructions were recorded for this step."}
					</Text>
				)}
			{!receipt.isPending && !receipt.isError && !restricted && (
				<section>
					<Text as="h3" role="label" weight="medium">
						Activity
					</Text>
					<Text as="p" tone="secondary">
						{event.kind === "mcp" || event.kind === "network"
							? "A call was recorded for this step."
							: "No additional activity was recorded."}
					</Text>
					{isTediCall && (
						<LinkedTediActivity
							runId={runId}
							executionEpoch={event.executionEpoch}
							path={event.path}
							attempt={event.attempt}
						/>
					)}
				</section>
			)}
			{!receipt.isPending && !receipt.isError && sensitive && isTediCall && (
				<section>
					<Text as="h3" role="label" weight="medium">
						Activity
					</Text>
					<Text as="p" tone="secondary">
						Assistant activity is withheld.
					</Text>
				</section>
			)}
			{receipt.isPending && (
				<LoadingArea className="h-20" label="Loading step details" />
			)}
			{parentUnavailable && parentReceipt.isFetching && (
				<LoadingArea className="h-20" label="Loading parent step details" />
			)}
			{parentUnavailable && parentReceipt.isError && (
				<LoadError
					title="Parent step details unavailable"
					error={parentReceipt.error}
					onRetry={() => parentReceipt.refetch()}
					retrying={parentReceipt.isFetching}
				/>
			)}
			{parentUnavailable &&
				!parentReceipt.isFetching &&
				!parentReceipt.isError && (
					<Text as="p" tone="secondary">
						Parent step details could not be verified.
					</Text>
				)}
			{receipt.isError && (
				<LoadError
					title="Step details unavailable"
					error={receipt.error}
					onRetry={() => receipt.refetch()}
					retrying={receipt.isFetching}
				/>
			)}
			{error && (
				<Alert variant="destructive">
					<AlertDescription>
						<pre className="m-0 whitespace-pre-wrap wrap-anywhere">{error}</pre>
					</AlertDescription>
				</Alert>
			)}
			{!error &&
				!receipt.isPending &&
				!receipt.isError &&
				!restricted &&
				event.outcome === "failure" && (
					<Text as="p" tone="secondary">
						No error details were recorded for this step.
					</Text>
				)}
			<div className="grid min-w-0 gap-2">
				<Text as="h3" role="label" weight="medium">
					Result
				</Text>
				{output.isFetching && (
					<LoadingArea className="h-20" label="Loading result" />
				)}
				{output.isError && (
					<LoadError
						title="Output unavailable"
						error={output.error}
						onRetry={() => output.refetch()}
						retrying={output.isFetching}
					/>
				)}
				{receipt.isPending ||
				parentUnavailable ||
				(outputPath && output.isFetching) ||
				receipt.isError ||
				(outputPath && output.isError) ? null : sample !== null ? (
					awaitingAnswer ? (
						<Text as="p" tone="secondary">
							The request was accepted. This record is not the final reply.
						</Text>
					) : (
						<Surface data-output-sample className="min-w-0 p-4">
							{!previewOnly && (
								<RunStepResult
									value={presentedResult.content}
									field={event.name === "clock" ? "timestamp" : undefined}
								/>
							)}
							{(response.truncated === true ||
								resultEnvelope.truncated === true) && (
								<Text as="p" tone="secondary">
									{previewOnly
										? "Only part of the result was recorded. The saved preview is in Technical details."
										: "Only part of the response was recorded."}
								</Text>
							)}
						</Surface>
					)
				) : (
					<Text as="p" tone="secondary">
						{outputHidden
							? "Sensitive output is hidden."
							: mismatched
								? "The saved output cannot be matched to this run."
								: "No result was saved for this step."}
					</Text>
				)}
			</div>
			{!receipt.isPending && !receipt.isError && !restricted && (
				<section>
					<Text as="h3" role="label" weight="medium">
						{parentCoordinates
							? "Step planned next steps"
							: "Planned next steps"}
					</Text>
					{declaredNext.length > 0 ? (
						<ul className="m-0 grid gap-2 pl-5">
							{declaredNext.map((entry, index) => (
								<li key={index}>
									{isReferenceCoordinate(entry)
										? "Recorded reference (see technical details)"
										: entry}
								</li>
							))}
						</ul>
					) : (
						<Text as="p" tone="secondary">
							Not recorded
						</Text>
					)}
				</section>
			)}
			{reference && <RunStepConversation reference={reference} />}
			<Collapsible className="min-w-0">
				<CollapsibleDefaultTrigger>Technical details</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<Text as="p" tone="secondary" className="m-0">
						Original identifiers and saved response for troubleshooting.
					</Text>
					{!outputHidden &&
						!mismatched &&
						Object.keys(presentedResult.technical).length > 0 && (
							<CodeBlock
								code={outputSample(presentedResult.technical) ?? ""}
								lang="json"
							/>
						)}
					{(declaredInputs.length > 0 || declaredNext.length > 0) &&
						!restricted && (
							<CodeBlock
								code={JSON.stringify(
									{ inputs: declaredInputs, usedNext: declaredNext },
									null,
									2,
								)}
								lang="json"
							/>
						)}
					<dl className="m-0 grid min-w-0 gap-3">
						<div>
							<Text as="dt" role="label">
								Step
							</Text>
							<dd className="m-0 mt-1 wrap-anywhere">
								<CodeInline>{event.name}</CodeInline>
							</dd>
						</div>
						<div>
							<Text as="dt" role="label">
								Tool or runner
							</Text>
							<dd className="m-0 mt-1 wrap-anywhere">
								<CodeInline>{event.lane}</CodeInline>
							</dd>
						</div>
						<div>
							<Text as="dt" role="label">
								Call and retry
							</Text>
							<dd className="m-0 mt-1">
								Call {event.count}
								{event.attempt ? ` · retry ${event.attempt}` : ""}
								{event.httpStatus ? ` · HTTP ${event.httpStatus}` : ""}
							</dd>
						</div>
						<div>
							<Text as="dt" role="label">
								Saved record
							</Text>
							<dd className="m-0 mt-1 wrap-anywhere">
								<CodeInline>{event.path}</CodeInline>
							</dd>
						</div>
					</dl>
					{technicalSample && (
						<div className="min-w-0 max-w-full max-h-96 overflow-auto p-1">
							<CodeBlock code={technicalSample} lang="json" />
						</div>
					)}
				</CollapsibleDefaultContent>
			</Collapsible>
		</div>
	);
}
