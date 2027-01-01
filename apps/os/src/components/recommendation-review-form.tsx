import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import type { DecisionSource } from "@tedix/api-contract/schemas/os-decision-deck";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import {
	canvasOutputsQueryOptions,
	workspaceWorkOfferProjectsQueryOptions,
} from "@/lib/query-options/workspaces";
import { CitedOutput } from "./cited-output";
import { Button } from "./kumo/button";
import { Input } from "./kumo/input";
import { OperationPicker } from "./operation-picker";
import { usePrincipalOptions } from "./work-form-pickers";
import { WorkReadFailure } from "./work-surface-primitives";

type Source = Extract<DecisionSource, { kind: "output" }>;

export function RecommendationReviewForm({
	workspaceId,
	projectId,
	viewerId,
	onSent,
}: {
	workspaceId: string;
	projectId?: string;
	viewerId: string;
	onSent: (id: string) => void;
}) {
	const questionId = useId();
	const client = useQueryClient();
	const files = useQuery(canvasOutputsQueryOptions(workspaceId));
	const projects = useQuery({
		...workspaceWorkOfferProjectsQueryOptions(workspaceId),
		enabled: !projectId,
	});
	const people = usePrincipalOptions("user", viewerId);
	const [project, setProject] = useState("");
	const [recipient, setRecipient] = useState("");
	const [question, setQuestion] = useState("");
	const [recommendation, setRecommendation] = useState<Source>();
	const [comparison, setComparison] = useState<Source>();
	const projectChoices = projects.data?.items ?? [];
	const selectedProject =
		projectId ||
		(projectChoices.length === 1 ? projectChoices[0]?.id : project);
	const send = useMutation({
		mutationFn: async () => {
			if (
				!selectedProject ||
				!recipient ||
				!question.trim() ||
				!recommendation ||
				!comparison
			)
				throw new Error(
					"Choose a project, reviewer and both files, and enter the decision question.",
				);
			return osApi.workInteractions.create({
				projectId: selectedProject,
				kind: "question",
				subject: question.trim(),
				prompt:
					"Review the two saved versions and record your decision with a reason.",
				reason: "You were asked to review this recommendation.",
				requestedFrom: { type: "user", id: recipient },
				metadata: {
					recommendationWorkspaceId: workspaceId,
					decisionSources: [recommendation, comparison],
				},
			});
		},
		onSuccess: (request) => {
			onSent(request.id);
			void client.invalidateQueries({
				queryKey: osQuery.workInteractions.key(),
			});
		},
	});
	const active =
		files.data?.items.filter(({ status }) => status === "active") ?? [];
	return (
		<form
			className="grid min-w-0 gap-3 rounded-lg border border-kumo-line p-3"
			onSubmit={(event) => {
				event.preventDefault();
				if (!send.isPending) send.mutate();
			}}
		>
			{!projectId && projectChoices.length !== 1 && (
				<OperationPicker
					label="Choose a linked project"
					options={projectChoices.map(({ id, name }) => ({
						value: id,
						label: name,
					}))}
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
			{!projectId && projects.isSuccess && projectChoices.length === 0 && (
				<p>Link a project you can work in before asking for a decision.</p>
			)}
			<OperationPicker
				label="Choose a reviewer"
				options={people.options}
				status={people.status}
				onRetry={people.retry}
				value={recipient}
				onSelect={setRecipient}
			/>
			{(
				[
					{
						kind: "document",
						label: "Recommendation document",
						selected: recommendation,
						select: setRecommendation,
					},
					{
						kind: "sheet",
						label: "Comparison sheet",
						selected: comparison,
						select: setComparison,
					},
				] as const
			).map(({ kind, label, selected, select }) => (
				<div key={kind} className="grid min-w-0 gap-1">
					<OperationPicker
						label={`Choose ${label.toLowerCase()}`}
						options={active
							.filter((file) => file.kind === kind)
							.map(({ id, title }) => ({ value: id, label: title }))}
						status={
							files.isError ? "error" : files.isPending ? "loading" : "ready"
						}
						onRetry={() => void files.refetch()}
						value={selected?.id ?? ""}
						onSelect={(id) => {
							const file = active.find((item) => item.id === id);
							if (file)
								select({
									kind: "output",
									id,
									revisionId: file.currentRevisionId,
								});
						}}
					/>
					{selected && (
						<CitedOutput
							title={`Preview saved ${label.toLowerCase()}`}
							outputId={selected.id}
							revisionId={selected.revisionId}
						/>
					)}
				</div>
			))}
			<label id={`${questionId}-label`} htmlFor={questionId}>
				Decision question
			</label>
			<Input
				id={questionId}
				aria-labelledby={`${questionId}-label`}
				required
				maxLength={300}
				value={question}
				onChange={(event) => setQuestion(event.target.value)}
				placeholder="Should we buy from the recommended supplier?"
			/>
			<p>
				The reviewer opens both saved versions with their existing workspace
				access.
			</p>
			<Button
				type="submit"
				className="w-fit"
				disabled={
					send.isPending ||
					!selectedProject ||
					!recipient ||
					!question.trim() ||
					!recommendation ||
					!comparison
				}
			>
				Send decision request
			</Button>
			{send.error && (
				<WorkReadFailure
					title="Decision request could not be sent"
					error={send.error}
				/>
			)}
		</form>
	);
}
