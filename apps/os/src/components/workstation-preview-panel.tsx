import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { workstationPreviewQueryOptions } from "@/lib/query-options/work";
import { formatDateTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { decodeWorkstationInspectionText } from "@/components/workstation-inspection-panel";

const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/i;

/**
 * Live preview of a port the Attempt's workstation lease declares. It looks
 * for a declaration on mount and shows nothing when there is none, so the
 * run view only gains a control when a preview exists. The capture is a
 * bounded snapshot, shown as an image or text and never run as a page.
 */
export function WorkstationPreviewPanel({
	workItemId,
	attemptId,
}: {
	workItemId: string;
	attemptId: string;
}) {
	const queryClient = useQueryClient();
	const authority = useOsOperationalContext().data?.authority;
	const allowed = Boolean(
		(authority?.role === "owner" || authority?.role === "admin") &&
		authority.permissions.includes("secrets:manage"),
	);
	const [open, setOpen] = useState(false);
	const [confirmingRevoke, setConfirmingRevoke] = useState(false);
	const previewOptions = workstationPreviewQueryOptions(workItemId, attemptId);
	const capture = useQuery({ ...previewOptions, enabled: allowed });
	const revoke = useMutation({
		mutationFn: (previewId: string) =>
			osApi.workItems.revokeAttemptWorkstationPreview({
				id: workItemId,
				attemptId,
				previewId,
			}),
		onSuccess: () => {
			setConfirmingRevoke(false);
			setOpen(false);
			queryClient.removeQueries({ queryKey: previewOptions.queryKey });
		},
	});
	if (!allowed || !capture.data || revoke.isSuccess) return null;
	const { preview, contentType, bodyBase64, truncated, status } = capture.data;
	const image =
		contentType && IMAGE_TYPES.test(contentType.split(";")[0] ?? "");
	return (
		<div className="mt-2 min-w-0">
			<div className="flex flex-wrap items-center gap-2">
				<Button
					size="sm"
					variant="secondary"
					aria-expanded={open}
					onClick={() => setOpen((value) => !value)}
				>
					{open ? "Hide preview" : "Open preview"}
				</Button>
				{open ? (
					<>
						<Button
							size="sm"
							variant="secondary"
							loading={capture.isFetching}
							onClick={() => void capture.refetch()}
						>
							Refresh capture
						</Button>
						<Button
							size="sm"
							variant="secondary"
							onClick={() => setConfirmingRevoke(true)}
						>
							Revoke
						</Button>
					</>
				) : null}
			</div>
			{open ? (
				<div className="mt-2 min-w-0">
					<Text role="label" tone="secondary">
						Port {preview.port} · HTTP {status} · captured{" "}
						{formatDateTime(new Date(capture.data.fetchedAt))}
						{truncated ? " · truncated" : ""}
					</Text>
					{image ? (
						<img
							alt="Workstation preview capture"
							className="mt-1 max-h-96 max-w-full"
							src={`data:${contentType.split(";")[0]};base64,${bodyBase64}`}
						/>
					) : (
						<pre className="mt-1 max-h-96 overflow-auto whitespace-pre-wrap type-tedix-caption">
							{decodeWorkstationInspectionText(bodyBase64) ??
								"Capture is not text or an image."}
						</pre>
					)}
					{capture.isError ? (
						<Text role="label">
							{errorMessage(capture.error, "Preview unavailable.")}
						</Text>
					) : null}
				</div>
			) : null}
			<ConfirmDialog
				open={confirmingRevoke}
				onOpenChange={(next) => {
					setConfirmingRevoke(next);
					if (!next) revoke.reset();
				}}
				title={`Revoke preview of port ${preview.port}?`}
				description="The preview is closed for good and cannot be reopened."
				confirmLabel="Revoke"
				pendingLabel="Revoking…"
				retryLabel="Try again"
				destructive
				isPending={revoke.isPending}
				error={revoke.error}
				onConfirm={() => revoke.mutate(preview.id)}
			/>
		</div>
	);
}
