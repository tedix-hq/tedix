import { DownloadSimple } from "@phosphor-icons/react";
import { isLocalSession } from "@/lib/local-inference";
import { useMutation } from "@tanstack/react-query";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	OsGadgetExecution,
	OsGadgetExportDescriptor,
} from "@tedix/api-contract/schemas/os-gadgets";
import type { ReactNode } from "react";
import { AppCallLogs } from "@/components/app-call-logs";
import {
	actionLabel,
	appCallFields,
	appCallInputSchema,
	type AppChangeLabels,
	connectionObservationSchema,
	isAppCall,
	shortValue,
	TERMINAL_EXECUTION_STATUSES,
} from "@/components/canvas-gadget-execution-result";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { CodeBlock } from "@/components/kumo/code";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { CopyableId } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { absoluteTime } from "@/lib/time";
import type { ActorDirectory } from "@/lib/work-actor";

const OWN_ACCESS_LABELS: Record<string, string> = {
	own_account: "Read with their own account",
	not_checked: "Not checked for this account",
	verified: "Their own account can open it",
	unverified: "They have an account; this provider has no access check yet",
	no_linked_account: "They have no linked account",
	no_access: "Their own account cannot open it",
	check_failed: "The check could not finish",
};

function Disclosure({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}) {
	return (
		<Collapsible>
			<CollapsibleDefaultTrigger className="group/disclosure">
				{label}
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent className="min-w-0 pt-2">
				{children}
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}

function RawJson({ value }: { value: JsonValue }) {
	return (
		<CodeBlock
			className="max-h-56 overflow-auto"
			code={JSON.stringify(value, null, 2)}
			lang="json"
		/>
	);
}

function FactList({ rows }: { rows: [string, ReactNode][] }) {
	return (
		<dl className="m-0 grid grid-cols-[minmax(6rem,auto)_minmax(0,1fr)] gap-x-4 gap-y-1">
			{rows.map(([label, value]) => (
				<div key={label} className="contents">
					<Text as="dt" role="label" tone="secondary">
						{label}
					</Text>
					<Text as="dd" role="label" className="m-0 min-w-0 break-words">
						{value}
					</Text>
				</div>
			))}
		</dl>
	);
}

/** Input or output as readable fields, with the exact JSON one click away. */
function ValueSection({ title, value }: { title: string; value: JsonValue }) {
	const plain =
		typeof value === "object" && value !== null && !Array.isArray(value)
			? Object.entries(value)
			: null;
	return (
		<section className="grid min-w-0 gap-1.5" aria-label={title}>
			<Text as="h4" role="label" weight="medium">
				{title}
			</Text>
			{plain === null ? (
				<Text role="label" className="break-words">
					{shortValue(value)}
				</Text>
			) : plain.length === 0 ? (
				<Text role="label" tone="secondary">
					Nothing
				</Text>
			) : (
				<FactList
					rows={plain.map(([key, entry]) => [
						key,
						typeof entry === "object" && entry !== null ? (
							<code className="font-mono type-tedix-caption">
								{JSON.stringify(entry)}
							</code>
						) : (
							shortValue(entry)
						),
					])}
				/>
			)}
			<Disclosure label="Show raw">
				<RawJson value={value} />
			</Disclosure>
		</section>
	);
}

function ConnectionObservation({
	execution,
	directory,
}: {
	execution: OsGadgetExecution;
	directory: ActorDirectory;
}) {
	const parsed = connectionObservationSchema.safeParse(execution.input);
	if (!parsed.success) return null;
	const read = parsed.data;
	return (
		<FactList
			rows={[
				["Read", `${read.resourceName ?? read.toolId} in ${read.providerId}`],
				[
					"Account",
					read.account === "organization"
						? "Organization account"
						: "Reader's own account",
				],
				[
					"Reader",
					directory.get(`user:${read.actingUserId}`)?.name || (
						<CopyableId value={read.actingUserId} label="reader ID" />
					),
				],
				[
					"Own access",
					`${OWN_ACCESS_LABELS[read.ownAccess] ?? read.ownAccess}${
						read.wouldDeny && read.mode === "audit"
							? " (audit week: would be refused)"
							: ""
					}`,
				],
			]}
		/>
	);
}

export function RunDetails({
	execution,
	exportDescriptors,
	directory,
	changes,
}: {
	changes: AppChangeLabels;
	execution: OsGadgetExecution;
	exportDescriptors: OsGadgetExportDescriptor[];
	directory: ActorDirectory;
}) {
	const lineage = execution.lineage;
	const observation = connectionObservationSchema.safeParse(execution.input);
	const appCall = appCallInputSchema.safeParse(execution.input);
	const entered = appCall.success ? appCallFields(appCall.data.args) : null;
	const exportExecution = useMutation({
		mutationFn: (exportId: string) =>
			osApi.osWorkspaces.executions.export({
				workspaceId: execution.workspaceId,
				gadgetId: execution.gadgetId,
				executionId: execution.id,
				exportId,
			}),
		onSuccess: (result) => {
			const download = document.createElement("a");
			download.href = result.url;
			download.download = result.fileName;
			download.rel = "noopener noreferrer";
			download.click();
		},
	});
	const technicalRows = (
		[
			["Run ID", execution.id],
			["Version", execution.revision ? `Version ${execution.revision}` : null],
			[
				"Permission check",
				`${execution.policyDecision.allowed ? "Allowed" : "Not allowed"}${
					execution.policyDecision.reasons.length > 0
						? ` (${execution.policyDecision.reasons.join(", ")})`
						: ""
				}`,
			],
			[
				"Permissions",
				execution.grantedCapabilities.length > 0
					? execution.grantedCapabilities.join(", ")
					: null,
			],
			["App run", lineage.runId],
			["Automation", lineage.workflowInstanceId],
			["Task", lineage.workItemId],
			["Approval", lineage.approvalRequestId],
			["Trace", lineage.traceBundleId],
			["Billing", isLocalSession() ? null : lineage.billingReservationId],
		] as [string, string | null][]
	).filter((row): row is [string, string] => typeof row[1] === "string");
	const evidence = execution.evidenceRefs ?? [];

	return (
		<div
			className="grid min-w-0 gap-4 border-kumo-hairline border-b bg-kumo-tint/40 px-3 pt-1 pb-4 sm:pl-7"
			data-execution-id={execution.id}
		>
			<Text role="caption" tone="secondary">
				{absoluteTime(execution.createdAt)}
				{execution.revision ? ` · Version ${execution.revision}` : ""}
			</Text>
			{observation.success && observation.data.containsRestrictedData && (
				<Badge variant="warning" className="w-fit">
					Contains restricted data
				</Badge>
			)}
			{execution.error && (
				<Alert variant="destructive">
					<AlertTitle>What went wrong</AlertTitle>
					<AlertDescription>{execution.error}</AlertDescription>
				</Alert>
			)}
			{execution.status === "denied" && !execution.error && (
				<Alert variant="destructive">
					<AlertTitle>This run was not allowed</AlertTitle>
					<AlertDescription>
						The app does not have permission to do this. Technical details below
						say which check stopped it.
					</AlertDescription>
				</Alert>
			)}
			{execution.status === "awaiting_approval" && (
				<Alert variant="warning">
					<AlertTitle>Waiting for approval</AlertTitle>
					<AlertDescription>
						It starts as soon as someone approves it.
					</AlertDescription>
				</Alert>
			)}
			{execution.status === "completed" && exportDescriptors.length > 0 && (
				<div className="flex flex-wrap items-center gap-2">
					<Text as="span" role="label" weight="medium">
						Download
					</Text>
					{exportDescriptors.map((descriptor) => (
						<Button
							key={descriptor.id}
							size="xs"
							variant="outline"
							disabled={exportExecution.isPending}
							onClick={() => exportExecution.mutate(descriptor.id)}
						>
							<DownloadSimple size={13} />
							{exportExecution.isPending &&
							exportExecution.variables === descriptor.id
								? `Preparing ${descriptor.label}…`
								: descriptor.label}
						</Button>
					))}
					{exportExecution.isError && (
						<Text as="span" role="label" tone="error">
							{errorMessage(
								exportExecution.error,
								"Could not download the file.",
							)}
						</Text>
					)}
				</div>
			)}
			{observation.success ? (
				<ConnectionObservation execution={execution} directory={directory} />
			) : appCall.success && isAppCall(execution) ? (
				<>
					<FactList
						rows={[
							[
								"Action",
								changes.get(appCall.data.method) ??
									actionLabel(appCall.data.method),
							],
							...(entered?.map(([label, value]): [string, ReactNode] => [
								label,
								typeof value === "object" && value !== null
									? JSON.stringify(value)
									: shortValue(value),
							]) ?? []),
							...(entered === null &&
							appCall.data.args !== undefined &&
							!(
								Array.isArray(appCall.data.args) &&
								appCall.data.args.length === 0
							)
								? ([
										[
											"With",
											<code key="args" className="font-mono type-tedix-caption">
												{JSON.stringify(appCall.data.args)}
											</code>,
										],
									] as [string, ReactNode][])
								: []),
						]}
					/>
					{entered !== null && (
						<Disclosure label="Show raw">
							<RawJson value={execution.input} />
						</Disclosure>
					)}
				</>
			) : (
				execution.input !== null && (
					<ValueSection title="Input" value={execution.input} />
				)
			)}
			{execution.output !== null && (
				<ValueSection title="Result" value={execution.output} />
			)}
			{isAppCall(execution) && (
				<AppCallLogs
					key={execution.id}
					workspaceId={execution.workspaceId}
					gadgetId={execution.gadgetId}
					callId={execution.id}
					finished={TERMINAL_EXECUTION_STATUSES.has(execution.status)}
				/>
			)}
			<Disclosure label="Technical details">
				<div className="grid min-w-0 gap-3">
					<FactList rows={technicalRows} />
					{execution.costs !== null && (
						<div className="grid gap-1">
							<Text as="span" role="label" tone="secondary">
								Usage recorded by the runtime (no price)
							</Text>
							{/* Raw on purpose: receipts carry runtime step counts and
							    durations, never money, so no figure is read out of it. */}
							<RawJson value={execution.costs} />
						</div>
					)}
					{evidence.length > 0 && (
						<div className="grid gap-1">
							<Text as="span" role="label" tone="secondary">
								Evidence
							</Text>
							<ul className="m-0 grid gap-1 pl-5">
								{evidence.map((ref) => (
									<Text
										as="li"
										role="label"
										tone="mono-secondary"
										key={ref}
										className="break-all"
									>
										{ref}
									</Text>
								))}
							</ul>
						</div>
					)}
				</div>
			</Disclosure>
		</div>
	);
}
