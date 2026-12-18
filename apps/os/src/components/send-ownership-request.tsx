import { errorMessage } from "@/lib/orpc-error";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { OperationPicker } from "@/components/work-operations-shared";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { workInteractionDetailQueryOptions } from "@/lib/query-options/work-operations";

export function SendOwnershipRequest({
	requestId,
	version,
	recipients,
}: {
	requestId: string;
	version: number;
	recipients: { id: string; label: string }[];
}) {
	const client = useQueryClient();
	const [recipientId, setRecipientId] = useState("");
	const send = useMutation({
		mutationFn: (id: string) =>
			osApi.workInteractions.routeOwnershipRequest({
				requestId,
				expectedRequestVersion: version,
				recipientId: id,
			}),
		onSuccess: (request) => {
			client.setQueryData(
				workInteractionDetailQueryOptions(requestId).queryKey,
				(detail) =>
					detail && detail.request.version < request.version
						? { ...detail, request, ownershipRecipients: undefined }
						: detail,
			);
			return client.invalidateQueries({
				queryKey: osQuery.workInteractions.key({ type: "query" }),
			});
		},
	});
	if (!recipients.length)
		return (
			<p>No active organization owner or admin can receive this request.</p>
		);
	const options = recipients.map(({ id, label }) => ({ value: id, label }));
	return (
		<div className="grid gap-2">
			<div className="flex flex-wrap items-center gap-2">
				<OperationPicker
					label="Send to…"
					options={options}
					value={recipientId}
					onSelect={setRecipientId}
				/>
				<Button
					disabled={
						!options.some(({ value }) => value === recipientId) ||
						send.isPending
					}
					onClick={() => send.mutate(recipientId)}
				>
					{send.isPending ? "Sending…" : "Send request"}
				</Button>
			</div>
			{send.error && (
				<p role="alert">
					{errorMessage(
						send.error,
						"The request could not be sent. Try again.",
					)}
				</p>
			)}
		</div>
	);
}
