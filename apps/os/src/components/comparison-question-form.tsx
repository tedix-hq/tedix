import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Textarea } from "@/components/kumo/textarea";
import { OperationPicker } from "@/components/operation-picker";
import { usePrincipalOptions } from "@/components/work-form-pickers";
import { WorkReadFailure } from "@/components/work-surface-primitives";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import {
	workspacePresenceQueryOptions,
	workspaceWorkOfferProjectsQueryOptions,
} from "@/lib/query-options/workspaces";
import { sheetSourceHref } from "@/lib/sheet-source-link";

export function ComparisonQuestionForm({
	outputId,
	workspaceId,
	base,
	earlier,
	part,
	disabled,
	onSending,
	onSent,
}: {
	outputId: string;
	workspaceId: string;
	base: number;
	earlier: number;
	part: number;
	disabled: boolean;
	onSending: (sending: boolean) => void;
	onSent: (requestId: string, recipient: string) => void;
}) {
	const id = useId();
	const client = useQueryClient();
	const projects = useQuery(
		workspaceWorkOfferProjectsQueryOptions(workspaceId),
	);
	const viewer = useQuery(workspacePresenceQueryOptions(workspaceId));
	const people = usePrincipalOptions("user", viewer.data?.userId);
	const [project, setProject] = useState("");
	const [recipientId, setRecipient] = useState("");
	const [question, setQuestion] = useState("");
	const choices = projects.data?.items ?? [];
	const selected =
		choices.length === 1
			? choices[0]
			: choices.find(({ id }) => id === project);
	const recipient = people.options.find(({ value }) => value === recipientId);
	const send = useMutation({
		mutationFn: async ({
			projectId,
			person,
		}: {
			projectId: string;
			person: { value: string; label: string };
		}) => {
			const versionLink = (revision: number) =>
				new URL(sheetSourceHref({ outputId, revision }), window.location.origin)
					.href;
			const request = await osApi.workInteractions.create({
				projectId,
				kind: "question",
				subject: question.trim(),
				prompt: `Part ${part} in the document comparison.\nCurrent value: ${versionLink(base)}\nProposed value: ${versionLink(earlier)}\nThe current value stays in place. Your reply does not change the document.`,
				reason: `The reviewer asked about part ${part} of a document comparison.`,
				requestedFrom: { type: "user", id: person.value },
				metadata: {
					protected: true,
					documentComparison: { outputId, base, earlier, part },
				},
			});
			return { request, person };
		},
		onMutate: () => onSending(true),
		onSettled: () => onSending(false),
		onSuccess: ({ request, person }) => {
			onSent(
				request.id,
				request.requestedFromId === person.value
					? person.label
					: "the assigned recipient",
			);
			void client.invalidateQueries({
				queryKey: osQuery.workInteractions.key(),
			});
		},
	});
	return (
		<form
			className="grid min-w-0 gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				if (
					!disabled &&
					!send.isPending &&
					selected &&
					recipient &&
					question.trim()
				)
					send.mutate({ projectId: selected.id, person: recipient });
			}}
		>
			{choices.length !== 1 && (
				<OperationPicker
					label="Choose a linked project"
					options={choices.map(({ id, name }) => ({ value: id, label: name }))}
					status={
						projects.isError
							? "error"
							: projects.isPending
								? "loading"
								: "ready"
					}
					onRetry={() => void projects.refetch()}
					value={project}
					onSelect={setProject}
				/>
			)}
			{projects.isSuccess && !choices.length && (
				<p>Link a project to this workspace to send a team question.</p>
			)}
			<OperationPicker
				label="Choose a teammate"
				options={people.options}
				status={people.status}
				onRetry={people.retry}
				value={recipientId}
				onSelect={setRecipient}
			/>
			<label id={`${id}-label`} htmlFor={id}>
				Question about part {part}
			</label>
			<Textarea
				id={id}
				aria-labelledby={`${id}-label`}
				required
				maxLength={300}
				value={question}
				onChange={(event) => setQuestion(event.target.value)}
			/>
			<p>
				The teammate gets links to the two saved versions. Their usual file
				access still applies.
			</p>
			<Button
				className="w-fit"
				type="submit"
				disabled={
					disabled ||
					send.isPending ||
					!selected ||
					!recipient ||
					!question.trim()
				}
			>
				Send question
			</Button>
			{send.error && (
				<WorkReadFailure
					title="Question could not be sent"
					error={send.error}
				/>
			)}
		</form>
	);
}
