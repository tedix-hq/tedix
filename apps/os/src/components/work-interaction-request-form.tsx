import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useStore } from "@tanstack/react-form";
import { useEffect, useRef } from "react";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { SelectItem } from "@/components/kumo/select";
import { WORK_QUESTION_RECIPIENT_LIMIT } from "@tedix/api-contract/schemas/work-interactions";
import { osApi } from "@/lib/api";
import { workSchedulerQueryOptions } from "@/lib/query-options/work-operations";
import { workItemReadinessQueryOptions } from "@/lib/query-options/work";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	FormPicker,
	useEpicOptions,
	usePrincipalOptions,
	useProjectOptions,
	useWorkItemOptions,
} from "@/components/work-form-pickers";
import {
	interactionRequestSchema,
	requestCitesTask,
	requestNeedsReason,
} from "@/components/request-rows";
import { WorkReadFailure } from "@/components/work-surface-primitives";
import { OperationPicker } from "./operation-picker";
import { germanCopy } from "@/shared/os-copy-de";

/** The "Ask for input" form. Stays mounted while closed so a draft survives. */
export function InteractionRequestForm({
	open,
	taskId,
	onCreated,
}: {
	open: boolean;
	/** The task it is asked from; the form then leaves out the choice. */
	taskId?: string;
	onCreated: () => void;
}) {
	const client = useQueryClient();
	const attempt = useRef({ payload: "", id: "" });
	const create = useMutation({
		mutationFn: async (value: z.output<typeof interactionRequestSchema>) => {
			const payload = JSON.stringify(value);
			if (attempt.current.payload !== payload)
				attempt.current = { payload, id: crypto.randomUUID() };
			const cited = requestCitesTask(value)
				? await osApi.workItems.getById({ id: value.contextId })
				: undefined;
			return osApi.workInteractions.create({
				...(value.contextType === "work_item"
					? { workItemId: value.contextId }
					: value.contextType === "case"
						? { caseId: value.contextId }
						: { projectId: value.contextId }),
				kind: value.kind,
				subject: value.subject,
				...(value.reason ? { reason: value.reason } : {}),
				prompt: value.prompt,
				requestedFrom: { type: value.targetType, id: value.targetId },
				...(value.additionalUserIds.length
					? {
							questionGroup: {
								id: attempt.current.id,
								additionalUserIds: value.additionalUserIds,
							},
						}
					: {}),
				metadata: cited
					? {
							decisionSources: [
								{
									kind: "work",
									id: value.contextId,
									version: cited.workItem.version,
									commentCount: cited.commentCount ?? cited.comments.length,
								},
							],
						}
					: {},
			});
		},
		onSuccess: async (_result, value) => {
			attempt.current = { payload: "", id: "" };
			form.setFieldValue("subject", "");
			form.setFieldValue("reason", "");
			form.setFieldValue("prompt", "");
			form.setFieldValue("additionalUserIds", []);
			onCreated();
			await Promise.all([
				client.invalidateQueries({ queryKey: osQueryKeys.workInteractions() }),
				client.invalidateQueries({
					queryKey: workSchedulerQueryOptions().queryKey,
				}),
				...(value.contextType === "work_item"
					? [
							client.invalidateQueries({
								queryKey: workItemReadinessQueryOptions(value.contextId)
									.queryKey,
							}),
						]
					: []),
			]);
		},
	});
	const form = useZodForm({
		schema: interactionRequestSchema,
		defaultValues: {
			contextType: "work_item",
			contextId: taskId ?? "",
			kind: "question",
			subject: "",
			reason: "",
			prompt: "",
			targetType: "user",
			targetId: "",
			additionalUserIds: [],
		},
		validateOn: "submit",
		onSubmit: ({ value }) => create.mutate(value),
	});
	const kind = useStore(form.store, (state) => state.values.kind);
	const contextType = useStore(form.store, (state) => state.values.contextType);
	const targetType = useStore(form.store, (state) => state.values.targetType);
	const targetId = useStore(form.store, (state) => state.values.targetId);
	const additionalUserIds = useStore(
		form.store,
		(state) => state.values.additionalUserIds,
	);
	const canAddPeople =
		kind === "question" && contextType === "work_item" && targetType === "user";
	// A chosen id belongs to one kind; clear it when the kind changes.
	useEffect(() => {
		form.setFieldValue("contextId", taskId ?? "");
	}, [contextType, form, taskId]);
	useEffect(() => {
		form.setFieldValue("targetId", "");
	}, [targetType, form]);
	useEffect(() => {
		if (!canAddPeople) form.setFieldValue("additionalUserIds", []);
	}, [canAddPeople, form]);
	const workItemPicker = useWorkItemOptions();
	const epicOptions = useEpicOptions();
	const projectOptions = useProjectOptions();
	const contextPicker =
		contextType === "work_item"
			? workItemPicker
			: contextType === "case"
				? epicOptions
				: projectOptions;
	const targetPicker = usePrincipalOptions(targetType);
	if (!open) return null;
	const contexts = {
		work_item: germanCopy("Task", "Aufgabe"),
		case: germanCopy("Work group", "Aufgabengruppe"),
		project: germanCopy("Project", "Projekt"),
	};
	const recipients = {
		user: germanCopy("Person", "Person"),
		tedi: "Tedi",
		external_agent: germanCopy("Connected agent", "Verbundener Agent"),
	};
	const kinds = {
		question: germanCopy("Question", "Frage"),
		input: germanCopy("Input", "Rückmeldung"),
		handoff: germanCopy("Handoff", "Übergabe"),
		coordination: germanCopy("Coordination", "Abstimmung"),
	};
	return (
		<PageSection id="ask-for-input-form" aria-labelledby="ask-for-input-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="ask-for-input-title">
						{germanCopy("Ask for input", "Rückfrage stellen")}
					</SectionTitle>
					<SectionDescription>
						{taskId
							? germanCopy(
									"Each person replies separately.",
									"Jede Person antwortet einzeln.",
								)
							: germanCopy(
									"Each person replies separately. Find answers under Requested by me.",
									"Jede Person antwortet einzeln. Antworten findest du unter „Von mir“.",
								)}
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<Surface className="p-4">
				<form
					className="grid gap-3 md:grid-cols-2"
					onSubmit={(event) => {
						event.preventDefault();
						event.stopPropagation();
						void form.handleSubmit();
					}}
				>
					{taskId ? null : (
						<FormField
							form={form}
							name="contextType"
							label={germanCopy("What is it about?", "Worum geht es?")}
						>
							{(field, meta) => (
								<FormSelect field={field} {...meta}>
									{Object.entries(contexts).map(([value, label]) => (
										<SelectItem key={value} value={value}>
											{label}
										</SelectItem>
									))}
								</FormSelect>
							)}
						</FormField>
					)}
					<FormField
						form={form}
						name="kind"
						label={germanCopy(
							"What are you asking for?",
							"Welche Art von Anfrage?",
						)}
					>
						{(field, meta) => (
							<FormSelect field={field} {...meta}>
								{Object.entries(kinds).map(([value, label]) => (
									<SelectItem key={value} value={value}>
										{label}
									</SelectItem>
								))}
							</FormSelect>
						)}
					</FormField>
					<FormField
						form={form}
						name="targetType"
						label={germanCopy("Who should answer?", "Wer soll antworten?")}
					>
						{(field, meta) => (
							<FormSelect field={field} {...meta}>
								{Object.entries(recipients).map(([value, label]) => (
									<SelectItem key={value} value={value}>
										{label}
									</SelectItem>
								))}
							</FormSelect>
						)}
					</FormField>
					{taskId ? null : (
						<FormField
							form={form}
							name="contextId"
							label={contexts[contextType]}
						>
							{(field) => (
								<FormPicker
									key={contextType}
									field={field}
									label={germanCopy(
										`Choose ${contextType === "work_item" ? "a task" : contextType === "case" ? "a work group" : "a project"}`,
										`${contexts[contextType]} auswählen`,
									)}
									options={contextPicker.options}
									status={contextPicker.status}
									onRetry={contextPicker.retry}
									onSearch={
										contextType === "work_item"
											? workItemPicker.onSearch
											: undefined
									}
								/>
							)}
						</FormField>
					)}
					<FormField form={form} name="targetId" label={recipients[targetType]}>
						{(field) => (
							<FormPicker
								key={targetType}
								field={field}
								label={germanCopy(
									`Choose ${targetType === "user" ? "a person" : targetType === "tedi" ? "a tedi" : "an agent"}`,
									`${recipients[targetType]} auswählen`,
								)}
								options={targetPicker.options.filter(
									({ value }) => !additionalUserIds.includes(value),
								)}
								status={targetPicker.status}
								onRetry={targetPicker.retry}
							/>
						)}
					</FormField>
					{canAddPeople && targetId && (
						<FormField
							form={form}
							name="additionalUserIds"
							label={germanCopy("Other people to ask", "Weitere Personen")}
						>
							{(field) => (
								<div className="grid min-w-0 gap-2">
									{additionalUserIds.map((id) => (
										<Button
											key={id}
											type="button"
											variant="ghost"
											className="min-w-0 justify-start whitespace-normal text-left"
											onClick={() =>
												field.handleChange(
													additionalUserIds.filter((userId) => userId !== id),
												)
											}
										>
											{germanCopy("Remove:", "Entfernen:")}{" "}
											{targetPicker.options.find(({ value }) => value === id)
												?.label ?? id}
										</Button>
									))}
									{additionalUserIds.length <
										WORK_QUESTION_RECIPIENT_LIMIT - 1 && (
										<OperationPicker
											label={germanCopy(
												"Add another person",
												"Person hinzufügen",
											)}
											options={targetPicker.options.filter(
												({ value }) =>
													value !== targetId &&
													!additionalUserIds.includes(value),
											)}
											status={targetPicker.status}
											onRetry={targetPicker.retry}
											value=""
											onSelect={(id) =>
												field.handleChange([...additionalUserIds, id])
											}
										/>
									)}
								</div>
							)}
						</FormField>
					)}
					{(
						[
							["subject", germanCopy("Subject", "Betreff")],
							[
								"reason",
								requestNeedsReason({ kind, targetType })
									? germanCopy(
											"Why are you asking them?",
											"Warum fragst du diese Person?",
										)
									: germanCopy("Reason (optional)", "Grund (optional)"),
							],
						] as const
					).map(([name, label]) => (
						<FormField key={name} form={form} name={name} label={label}>
							{(field, meta) => <FormInput field={field} {...meta} />}
						</FormField>
					))}
					<FormField
						form={form}
						name="prompt"
						label={germanCopy(
							"What should they answer?",
							"Was sollen sie beantworten?",
						)}
					>
						{(field, meta) => <FormTextarea field={field} {...meta} />}
					</FormField>
					<Button disabled={create.isPending} type="submit">
						{germanCopy("Send request", "Anfrage senden")}
					</Button>
					{create.error ? (
						<WorkReadFailure
							title={germanCopy(
								"Your request was not sent",
								"Deine Anfrage wurde nicht gesendet",
							)}
							error={create.error}
						/>
					) : null}
				</form>
			</Surface>
		</PageSection>
	);
}
