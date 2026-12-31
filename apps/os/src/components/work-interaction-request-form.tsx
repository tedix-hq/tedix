import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useStore } from "@tanstack/react-form";
import { useEffect } from "react";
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
import { osApi } from "@/lib/api";
import { sentenceCase } from "@/lib/format";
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
import { interactionRequestSchema } from "@/components/request-rows";
import { MutationError } from "./work-operations-shared";

/** The "Ask for input" form. Stays mounted while closed so a draft survives. */
export function InteractionRequestForm({
	open,
	onCreated,
}: {
	open: boolean;
	onCreated: () => void;
}) {
	const client = useQueryClient();
	const create = useMutation({
		mutationFn: (value: z.output<typeof interactionRequestSchema>) =>
			osApi.workInteractions.create({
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
				metadata: {},
			}),
		onSuccess: async (_result, value) => {
			form.setFieldValue("subject", "");
			form.setFieldValue("reason", "");
			form.setFieldValue("prompt", "");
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
			contextId: "",
			kind: "question",
			subject: "",
			reason: "",
			prompt: "",
			targetType: "user",
			targetId: "",
		},
		validateOn: "submit",
		onSubmit: ({ value }) => create.mutate(value),
	});
	const kind = useStore(form.store, (state) => state.values.kind);
	const contextType = useStore(form.store, (state) => state.values.contextType);
	const targetType = useStore(form.store, (state) => state.values.targetType);
	// A chosen id belongs to one kind; clear it when the kind changes.
	useEffect(() => {
		form.setFieldValue("contextId", "");
	}, [contextType, form]);
	useEffect(() => {
		form.setFieldValue("targetId", "");
	}, [targetType, form]);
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
	return (
		<PageSection id="ask-for-input-form" aria-labelledby="ask-for-input-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="ask-for-input-title">Ask for input</SectionTitle>
					<SectionDescription>
						Need replies from several people? Send a separate request to each
						person about the same task, work group or project. Track their
						answers under Requested by me.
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
					<FormField form={form} name="contextType" label="What is it about?">
						{(field, meta) => (
							<FormSelect field={field} {...meta}>
								<SelectItem value="work_item">Task</SelectItem>
								<SelectItem value="case">Work group</SelectItem>
								<SelectItem value="project">Project</SelectItem>
							</FormSelect>
						)}
					</FormField>
					<FormField form={form} name="kind" label="What are you asking for?">
						{(field, meta) => (
							<FormSelect field={field} {...meta}>
								{["question", "input", "handoff", "coordination"].map(
									(value) => (
										<SelectItem key={value} value={value}>
											{sentenceCase(value)}
										</SelectItem>
									),
								)}
							</FormSelect>
						)}
					</FormField>
					<FormField form={form} name="targetType" label="Who should answer?">
						{(field, meta) => (
							<FormSelect field={field} {...meta}>
								<SelectItem value="user">Person</SelectItem>
								<SelectItem value="tedi">Tedi</SelectItem>
								<SelectItem value="external_agent">Connected agent</SelectItem>
							</FormSelect>
						)}
					</FormField>
					<FormField
						form={form}
						name="contextId"
						label={
							contextType === "work_item"
								? "Task"
								: contextType === "case"
									? "Work group"
									: "Project"
						}
					>
						{(field) => (
							<FormPicker
								key={contextType}
								field={field}
								label={`Choose ${contextType === "work_item" ? "a task" : contextType === "case" ? "a work group" : "a project"}`}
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
					<FormField
						form={form}
						name="targetId"
						label={
							targetType === "user"
								? "Person to ask"
								: targetType === "tedi"
									? "Tedi to ask"
									: "Agent to ask"
						}
					>
						{(field) => (
							<FormPicker
								key={targetType}
								field={field}
								label={`Choose ${targetType === "user" ? "a person" : targetType === "tedi" ? "a tedi" : "an agent"}`}
								options={targetPicker.options}
								status={targetPicker.status}
								onRetry={targetPicker.retry}
							/>
						)}
					</FormField>
					{(
						[
							["subject", "Subject"],
							["reason", "Why it needs them (one line)"],
						] as const
					).map(([name, label]) => (
						<FormField key={name} form={form} name={name} label={label}>
							{(field, meta) => <FormInput field={field} {...meta} />}
						</FormField>
					))}
					<FormField form={form} name="prompt" label="What should they answer?">
						{(field, meta) => <FormTextarea field={field} {...meta} />}
					</FormField>
					<Button disabled={create.isPending} type="submit">
						Create {sentenceCase(kind)}
					</Button>
					<MutationError error={create.error} />
				</form>
			</Surface>
		</PageSection>
	);
}
