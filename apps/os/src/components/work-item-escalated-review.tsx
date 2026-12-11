import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";

type Decision = "close" | "recheck";

const COPY: Record<
	Decision,
	{ button: string; title: string; description: string; pending: string }
> = {
	close: {
		button: "Close",
		title: "Close this Work?",
		description:
			"The Work is completed with the latest hand-in as it is. Your reason is saved in Work activity.",
		pending: "Closing…",
	},
	recheck: {
		button: "Request another Check",
		title: "Request another Check?",
		description:
			"One more independent Check judges the latest hand-in. Your reason is saved in Work activity.",
		pending: "Requesting…",
	},
};

export function WorkItemEscalatedReviewDecision({
	itemId,
}: {
	itemId: string;
}) {
	const [action, setAction] = useState<Decision | null>(null);
	const [shown, setShown] = useState<Decision>("close");
	const [reason, setReason] = useState("");
	const client = useQueryClient();
	const decide = useMutation({
		mutationFn: (choice: Decision) =>
			osApi.workItems.decideEscalatedReview({
				id: itemId,
				action: choice,
				reason: reason.trim(),
			}),
		onSuccess: () => {
			setAction(null);
			return client.invalidateQueries({
				queryKey: osQuery.workItems.key({ type: "query" }),
			});
		},
	});
	const copy = COPY[shown];
	const start = (choice: Decision) => {
		decide.reset();
		setReason("");
		setShown(choice);
		setAction(choice);
	};
	return (
		<div className="grid gap-2">
			<Text as="p" className="m-0" tone="secondary">
				The Check after the rethink failed. Decide how to proceed.
			</Text>
			<div className="flex flex-wrap gap-2">
				<Button size="sm" variant="outline" onClick={() => start("close")}>
					{COPY.close.button}
				</Button>
				<Button size="sm" variant="outline" onClick={() => start("recheck")}>
					{COPY.recheck.button}
				</Button>
			</div>
			<ConfirmDialog
				open={action !== null}
				onOpenChange={(next) => {
					if (!next) setAction(null);
				}}
				title={copy.title}
				description={copy.description}
				confirmLabel={copy.button}
				pendingLabel={copy.pending}
				isPending={decide.isPending}
				confirmDisabled={!reason.trim()}
				error={decide.error}
				onConfirm={() => decide.mutate(shown)}
			>
				<Textarea
					aria-label="Reason for your decision"
					placeholder="Why are you choosing this?"
					value={reason}
					maxLength={4000}
					disabled={decide.isPending}
					onChange={(event) => setReason(event.target.value)}
				/>
			</ConfirmDialog>
		</div>
	);
}
