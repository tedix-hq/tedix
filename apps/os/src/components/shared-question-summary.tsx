import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import type { GetWorkInteractionResultSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import {
	SHARED_QUESTION_DECISION_PREFIX,
	sharedQuestionDecisionBody,
} from "@tedix/api-contract/utils/work-interaction-text";
import type * as z from "zod";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { requestHref } from "./request-rows";
import { MutationError, namedWorkPrincipal } from "./work-operations-shared";

export function SharedQuestionSummary({
	group,
	workItemId,
	requestId,
	senderId,
	names,
}: {
	group: NonNullable<
		z.infer<typeof GetWorkInteractionResultSchema>["questionGroup"]
	>;
	workItemId: string;
	requestId: string;
	senderId: string;
	names: ReadonlyMap<string, string>;
}) {
	const client = useQueryClient();
	const heading = useId();
	const [choice, setChoice] = useState("");
	const [reason, setReason] = useState("");
	const replied = group.recipients.filter(
		(recipient) => recipient.hasReplied,
	).length;
	const decision = useMutation({
		mutationFn: async () => {
			const result = await osApi.workItems.addComment({
				id: workItemId,
				idempotencyKey: `${SHARED_QUESTION_DECISION_PREFIX}${group.id}`,
				body: sharedQuestionDecisionBody(group.id, choice, reason),
			});
			if (result.authorType !== "user" || result.authorId !== senderId)
				throw new Error(
					"Could not confirm the saved decision was recorded in your name.",
				);
			return result;
		},
		onSuccess: () => {
			void client.invalidateQueries({ queryKey: osQuery.workItems.key() });
			void client.invalidateQueries({
				queryKey: osQueryKeys.workInteractions(),
			});
		},
	});
	return (
		<Surface className="grid min-w-0 gap-3 p-4" aria-labelledby={heading}>
			<Text as="h2" role="section" id={heading}>
				Teammate replies
			</Text>
			<Text as="p">
				{replied} of {group.recipients.length} replied. Replies do not indicate
				group agreement.
			</Text>
			<ul className="grid min-w-0 gap-2">
				{group.recipients.map(
					({ requestId: id, userId, hasReplied, state, delegated }) => (
						<li
							key={id}
							className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3"
						>
							<Link
								variant="record"
								href={requestHref(id)}
								aria-current={id === requestId ? "page" : undefined}
								className="break-words"
							>
								{namedWorkPrincipal("user", userId, names)}
							</Link>
							<Text as="span" role="label" tone="secondary">
								{hasReplied
									? "Replied"
									: state !== "open"
										? "Closed without reply"
										: delegated
											? "Delegated"
											: "Awaiting reply"}
							</Text>
						</li>
					),
				)}
			</ul>
			{group.decisionRecorded || decision.data ? (
				<Text as="p" role="body" aria-live="polite">
					Final choice recorded on the{" "}
					<Link href={`/work/items/${workItemId}`}>linked task</Link>.
				</Text>
			) : (
				<form
					className="grid min-w-0 gap-3 border-t border-kumo-line pt-3"
					onSubmit={(event) => {
						event.preventDefault();
						if (choice.trim() && reason.trim() && !decision.isPending)
							decision.mutate();
					}}
				>
					<Text as="p" tone="secondary">
						Record your decision when ready. Teammates who haven't replied can
						still answer.
					</Text>
					<label className="grid min-w-0 gap-1">
						<Text as="span" role="label" id={`${heading}-choice`}>
							Final choice
						</Text>
						<Input
							aria-labelledby={`${heading}-choice`}
							required
							maxLength={300}
							value={choice}
							onChange={(event) => setChoice(event.target.value)}
						/>
					</label>
					<label className="grid min-w-0 gap-1">
						<Text as="span" role="label" id={`${heading}-reason`}>
							Reason
						</Text>
						<Textarea
							aria-labelledby={`${heading}-reason`}
							required
							maxLength={3000}
							value={reason}
							onChange={(event) => setReason(event.target.value)}
						/>
					</label>
					<Button
						type="submit"
						className="w-fit"
						disabled={decision.isPending || !choice.trim() || !reason.trim()}
					>
						Record on task
					</Button>
					<MutationError error={decision.error} />
				</form>
			)}
		</Surface>
	);
}
