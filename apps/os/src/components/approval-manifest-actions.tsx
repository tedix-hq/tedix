import type { ApprovalReviewManifest } from "@tedix/api-contract/contracts/tedi-approvals";
import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { ApprovalDecisionCopy } from "@/components/approval-decision-copy";
import { Badge } from "@/components/kumo/badge";
import { CodeBlock } from "@/components/kumo/code";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import {
	MachineApprovalReview,
	machineApprovalData,
	redactMachineApproval,
} from "@/components/machine-approval-review";
import { formatDateTime } from "@/lib/time";
import {
	formatManifestActionEnvelope,
	type ManifestDecision,
} from "./approval-manifest-envelope";
import { ApprovalProvenanceDisclosure } from "./approval-provenance";
import { BrowserTakeoverLiveView } from "./browser-takeover-live-view";

type ManifestAction = ApprovalReviewManifest["actions"][number];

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

export function ApprovalManifestActions({
	manifest,
	decisions,
	disabled,
	onDecision,
}: {
	manifest: ApprovalReviewManifest;
	decisions: Record<string, ManifestDecision>;
	disabled: boolean;
	onDecision: (id: string, decision: ManifestDecision | undefined) => void;
}) {
	return (
		<ol
			className="m-0 grid list-none gap-2 p-0"
			aria-label="Ordered approval requests"
		>
			{manifest.actions.map((action) => {
				const request = action.approval;
				const machineAction = machineApprovalData(request.payload);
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
						disabled: !decidable || Boolean(request.approvalBlocker),
					},
					...(request.actionType === HOME_MACHINE_WRITE_ACTION &&
					typeof request.payload.grantKey === "string"
						? [
								{
									value: "approve_for_grant" as const,
									label: "Keep allowing this",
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
						{machineAction ? (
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
						{request.approvalBlocker && (
							<p role="alert">{request.approvalBlocker}</p>
						)}
						<Collapsible>
							<CollapsibleDefaultTrigger className="group/disclosure">
								Exact input, supporting records and identity
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent keepMounted>
								<CodeBlock
									lang="json"
									showCopyButton
									className="mt-2 max-h-80 overflow-auto"
									code={formatManifestActionEnvelope(
										action,
										machineAction
											? redactMachineApproval(request.payload)
											: request.payload,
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
