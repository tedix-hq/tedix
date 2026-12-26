import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { formatDateTime } from "@/lib/time";
import { LoadingArea } from "@/components/loading-area";
import {
	MachineApprovalReview,
	machineApprovalData,
	exactFileQuestion,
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
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { ApprovalManifestActions } from "./approval-manifest-actions";
import {
	buildManifestResolution,
	type ManifestDecision,
} from "./approval-manifest-envelope";

type Resolution = Awaited<
	ReturnType<typeof osApi.tediApprovals.resolveReviewManifest>
>;

const observedOutcomeLabels = {
	approved: "Approved",
	vetoed: "Vetoed",
	failed: "Failed",
	unknown: "Outcome unknown",
	conflict: "Conflict",
} satisfies Record<Resolution["results"][number]["outcome"], string>;

export function ApprovalManifestReview({
	approvalRequestIds,
	onClose,
}: {
	approvalRequestIds: string[];
	onClose: () => void;
}) {
	const client = useQueryClient();
	const [decisions, setDecisions] = useState<Record<string, ManifestDecision>>(
		{},
	);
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
		mutationFn: async (choices: Record<string, ManifestDecision>) => {
			if (!query.data)
				throw new Error("Load the approval requests before deciding.");
			return osApi.tediApprovals.resolveReviewManifest(
				buildManifestResolution(approvalRequestIds, query.data, choices),
			);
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
		const submit = (choice: ManifestDecision) => {
			setSubmitted(true);
			resolve.mutate({ [single.approval.id]: choice });
		};
		return (
			<Surface
				tier="panel"
				render={
					<section
						aria-label={
							homeMachineWrite
								? "Review request to change this computer"
								: "Review exact files"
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
								Keep allowing this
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
