import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { formatDateTime } from "@/lib/time";
import { LoadingArea } from "@/components/loading-area";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { ApprovalDecisionCopy } from "@/components/approval-decision-copy";
import {
	MachineApprovalReview,
	machineApprovalData,
	exactFileQuestion,
	redactMachineApproval,
} from "@/components/machine-approval-review";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { CodeBlock } from "@/components/kumo/code";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { ApprovalProvenanceDisclosure } from "./approval-provenance";
import { BrowserTakeoverLiveView } from "./browser-takeover-live-view";

type Manifest = Awaited<
	ReturnType<typeof osApi.tediApprovals.getReviewManifest>
>;
type Decision = "approve" | "approve_for_grant" | "veto";
type Resolution = Awaited<
	ReturnType<typeof osApi.tediApprovals.resolveReviewManifest>
>;
type ManifestAction = Manifest["actions"][number];

const approvalStatusLabels = {
	pending: "Waiting for review",
	approved: "Approved",
	rejected: "Rejected",
	cancelled: "Cancelled",
	expired: "Expired",
} satisfies Record<ManifestAction["approval"]["status"], string>;

const executionStateLabels = {
	none: "Not run yet",
	succeeded: "Ran",
	failed: "Failed",
	unknown: "Result unknown",
} satisfies Record<ManifestAction["execution"]["state"], string>;

const observedOutcomeLabels = {
	approved: "Approved",
	vetoed: "Vetoed",
	failed: "Failed",
	unknown: "Outcome unknown",
	conflict: "Conflict",
} satisfies Record<Resolution["results"][number]["outcome"], string>;

function ApprovalManifestActions({
	manifest,
	decisions,
	disabled,
	onDecision,
}: {
	manifest: Manifest;
	decisions: Record<string, Decision>;
	disabled: boolean;
	onDecision: (id: string, decision: Decision | undefined) => void;
}) {
	return (
		<ol
			className="m-0 grid list-none gap-2 p-0"
			aria-label="Ordered approval requests"
		>
			{manifest.actions.map((action) => {
				const request = action.approval;
				const pending =
					request.status === "pending" &&
					!request.review.timeout.expired &&
					Date.parse(request.expiresAt) > Date.now();
				const decidable =
					!disabled &&
					pending &&
					request.review.decisionMode === "approve_or_reject";
				const choice = decisions[request.id] ?? "pending";
				const choices = [
					{ value: "pending" as const, label: "Keep pending", disabled },
					{
						value: "approve" as const,
						label:
							request.actionType === HOME_MACHINE_WRITE_ACTION
								? "Approve once"
								: "Choose approval",
						disabled: !decidable,
					},
					...(request.actionType === HOME_MACHINE_WRITE_ACTION &&
					typeof request.payload.grantKey === "string"
						? [
								{
									value: "approve_for_grant" as const,
									label: "Always for this grant",
									disabled: !decidable,
								},
							]
						: []),
					{
						value: "veto" as const,
						label: "Choose veto",
						disabled: !decidable,
					},
				];
				return (
					<Surface
						key={request.id}
						render={<li />}
						className="grid gap-3 px-3 py-3"
					>
						{machineApprovalData(request.payload) ? (
							<>
								<Text weight="semibold">
									{request.review.summary || request.description}
								</Text>
								<MachineApprovalReview payload={request.payload} />
							</>
						) : (
							<ApprovalDecisionCopy approval={request} />
						)}
						<div className="flex flex-wrap gap-2">
							<Badge variant="outline">Selected</Badge>
							<Badge variant="outline">
								{approvalStatusLabels[request.status]}
							</Badge>
							<Badge variant="outline">
								{executionStateLabels[action.execution.state]}
							</Badge>
							<Text as="span" role="label" tone="secondary">
								Expires {formatDateTime(new Date(request.expiresAt))}
							</Text>
						</div>
						<Collapsible>
							<CollapsibleDefaultTrigger className="group/disclosure">
								Exact input, supporting records and identity
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent keepMounted>
								<CodeBlock
									lang="json"
									showCopyButton
									className="mt-2 max-h-80 overflow-auto"
									code={JSON.stringify(
										{
											approvalRequestId: request.id,
											tediId: request.tediId,
											organizationId: request.orgId,
											workflowId: request.workflowId,
											actionType: request.actionType,
											description: request.description,
											canonicalInputHash: action.canonicalInputHash,
											expiresAt: request.expiresAt,
											payload: machineApprovalData(request.payload)
												? redactMachineApproval(request.payload)
												: request.payload,
											evidenceRefs: request.review.evidenceRefs,
											timeout: request.review.timeout,
											interaction: request.review.interaction,
											execution: action.execution,
										},
										null,
										2,
									)}
								/>
							</CollapsibleDefaultContent>
						</Collapsible>
						{request.actionType === "browser.live_view_takeover" ? (
							<BrowserTakeoverLiveView approvalId={request.id} />
						) : null}
						<ApprovalProvenanceDisclosure approvalRequestId={request.id} />
						<div className="flex min-w-0 flex-wrap items-center gap-2">
							<SegmentedControl
								ariaLabel={`Decision for ${request.description}`}
								value={choice}
								onValueChange={(value) =>
									onDecision(
										request.id,
										value === "pending" ? undefined : value,
									)
								}
								options={choices}
							/>
						</div>
					</Surface>
				);
			})}
		</ol>
	);
}

export function ApprovalManifestReview({
	approvalRequestIds,
	onClose,
}: {
	approvalRequestIds: string[];
	onClose: () => void;
}) {
	const client = useQueryClient();
	const [decisions, setDecisions] = useState<Record<string, Decision>>({});
	const [submitted, setSubmitted] = useState(false);
	const [result, setResult] = useState<Resolution>();
	const manifestHash = useRef<string | undefined>(undefined);
	const query = useQuery({
		...osQuery.tediApprovals.getReviewManifest.queryOptions({
			input: { approvalRequestIds },
		}),
		staleTime: 0,
		refetchOnWindowFocus: true,
		refetchOnReconnect: true,
	});
	useEffect(() => {
		const nextHash = query.data?.manifestHash;
		if (!nextHash) return;
		if (manifestHash.current && manifestHash.current !== nextHash) {
			setDecisions({});
			// A background refresh can observe our own in-flight decision. It
			// must not clear its uncertain outcome or unlock another submission.
			if (!submitted) {
				setResult(undefined);
				resolve.reset();
			}
		}
		manifestHash.current = nextHash;
	}, [query.data?.manifestHash]);
	const resolve = useMutation({
		retry: false,
		mutationFn: async (choices: Record<string, Decision>) => {
			if (!query.data)
				throw new Error("Load the approval requests before deciding.");
			return osApi.tediApprovals.resolveReviewManifest({
				approvalRequestIds,
				expectedManifestHash: query.data.manifestHash,
				decisions: query.data.actions.flatMap((action) => {
					const decision = choices[action.approval.id];
					return decision
						? [
								{
									approvalRequestId: action.approval.id,
									expectedCanonicalInputHash: action.canonicalInputHash,
									decision,
								},
							]
						: [];
				}),
			});
		},
		onSuccess: (value) => setResult(value),
		onSettled: async () => {
			await client.invalidateQueries({ queryKey: osQueryKeys.approvals() });
		},
	});
	const refresh = async () => {
		setDecisions({});
		setResult(undefined);
		resolve.reset();
		setSubmitted(true);
		const next = await query.refetch();
		if (!next.isError) setSubmitted(false);
	};
	const single =
		query.data?.actions.length === 1 ? query.data.actions[0] : undefined;
	const homeMachineWrite =
		single?.approval.actionType === HOME_MACHINE_WRITE_ACTION &&
		Boolean(machineApprovalData(single.approval.payload));
	const fileQuestion =
		single &&
		single.approval.id === approvalRequestIds[0] &&
		approvalRequestIds.length === 1 &&
		(homeMachineWrite
			? single.approval.description
			: exactFileQuestion(single.approval.payload));
	if (
		single &&
		fileQuestion &&
		!submitted &&
		!query.isError &&
		!resolve.isError &&
		single.approval.status === "pending" &&
		single.approval.review.decisionMode === "approve_or_reject" &&
		!single.approval.review.timeout.expired &&
		Date.parse(single.approval.expiresAt) > Date.now()
	) {
		const submit = (choice: Decision) => {
			setSubmitted(true);
			resolve.mutate({ [single.approval.id]: choice });
		};
		return (
			<Surface
				tier="panel"
				render={
					<section
						aria-label={
							homeMachineWrite ? "Review machine write" : "Review exact files"
						}
					/>
				}
				className="grid gap-3 p-4"
			>
				<Text as="h3" weight="semibold">
					{fileQuestion}
				</Text>
				{homeMachineWrite ? (
					<Text tone="secondary">
						Expires {formatDateTime(new Date(single.approval.expiresAt))}
					</Text>
				) : (
					<Text>{single.approval.description}</Text>
				)}
				<MachineApprovalReview payload={single.approval.payload} />
				<div className="flex flex-wrap gap-2">
					<Button disabled={query.isFetching} onClick={() => submit("approve")}>
						{homeMachineWrite ? "Approve once" : "Allow once"}
					</Button>
					{homeMachineWrite &&
						typeof single.approval.payload.grantKey === "string" && (
							<Button
								variant="outline"
								disabled={query.isFetching}
								onClick={() => submit("approve_for_grant")}
							>
								Always for this grant
							</Button>
						)}
					<Button
						variant="outline"
						disabled={query.isFetching}
						onClick={() => submit("veto")}
					>
						Decline
					</Button>
				</div>
			</Surface>
		);
	}
	return (
		<section
			aria-label="Review selected approval requests"
			className="grid gap-3"
		>
			{query.data && query.data.actions.length > 1 && (
				<Text>
					Choose which linked requests to allow. Unanswered requests stay
					pending.
				</Text>
			)}
			{query.isPending ? (
				<LoadingArea className="h-24" label="Loading approval requests" />
			) : null}
			{query.error ? (
				<LoadError
					title="Review needs refreshing"
					error={query.error}
					help="Refresh to read current state; decisions are never retried automatically."
					onRetry={refresh}
					retrying={query.isFetching}
					retryDisabled={resolve.isPending}
				/>
			) : null}
			{resolve.error ? (
				<Alert variant="destructive">
					<AlertTitle>Review needs refreshing</AlertTitle>
					<AlertDescription>
						{errorMessage(resolve.error, "Your response could not be sent.")} A
						response failure does not prove that no action ran. Refresh to read
						current state; decisions are never retried automatically.
					</AlertDescription>
				</Alert>
			) : null}
			{query.data ? (
				<ApprovalManifestActions
					manifest={query.data}
					decisions={decisions}
					disabled={
						submitted || resolve.isPending || query.isFetching || query.isError
					}
					onDecision={(id, decision) =>
						setDecisions((current) => {
							const next = { ...current };
							if (decision) next[id] = decision;
							else delete next[id];
							return next;
						})
					}
				/>
			) : null}
			{result ? (
				<section aria-label="Per-request outcomes" aria-live="polite">
					<Text as="h4" role="section">
						Observed outcomes
					</Text>
					<ul>
						{result.results.map((row) => (
							<li key={row.approvalRequestId}>
								<Badge
									variant={row.outcome === "unknown" ? "warning" : "outline"}
								>
									{observedOutcomeLabels[row.outcome]}
								</Badge>{" "}
								·{" "}
								{result.manifest.actions.find(
									(action) => action.approval.id === row.approvalRequestId,
								)?.approval.description || "Approval request"}
								: {row.reason}
							</li>
						))}
					</ul>
					{result.results.some((row) => row.outcome === "unknown") ? (
						<Alert variant="warning">
							<AlertTitle>Check before approving again</AlertTitle>
							<AlertDescription>
								We could not confirm whether one approved action finished. Check
								its result before approving again.
							</AlertDescription>
						</Alert>
					) : null}
					<Text as="p" role="body">
						Approving records your decision. It does not confirm that the action
						finished.
					</Text>
				</section>
			) : null}
			<div className="flex flex-wrap gap-2">
				<Button
					disabled={
						!query.data ||
						query.isError ||
						query.isFetching ||
						resolve.isPending ||
						submitted ||
						Object.keys(decisions).length === 0
					}
					onClick={() => {
						setSubmitted(true);
						resolve.mutate(decisions);
					}}
				>
					Submit explicit decisions
				</Button>
				<Button
					variant="outline"
					disabled={resolve.isPending || query.isFetching}
					onClick={() => void refresh()}
				>
					Refresh review
				</Button>
				<Button
					variant="outline"
					disabled={resolve.isPending}
					onClick={onClose}
				>
					Close review
				</Button>
			</div>
		</section>
	);
}
