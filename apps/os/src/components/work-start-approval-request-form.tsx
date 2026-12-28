import { CreateWorkApprovalProposalInputSchema } from "@tedix/api-contract/schemas/work-approvals";
import { useStore } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { DateTimePicker } from "@/components/kumo/date-picker";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { ResponsiveFormSurface } from "@/components/kumo/responsive-form-surface";
import { SelectItem } from "@/components/kumo/select";
import {
	FormPicker,
	type PickerSource,
	usePrincipalOptions,
	useWorkItemOptions,
} from "@/components/work-form-pickers";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { workItemReadinessQueryOptions } from "@/lib/query-options/work";
import { workSchedulerQueryOptions } from "@/lib/query-options/work-operations";
import { ApprovalRequestError } from "./work-operations-shared";

const proposalSchema = CreateWorkApprovalProposalInputSchema.shape.proposal;

const approvalProposalSchema = z
	.object({
		workItemId: z.string().trim().min(1, "Choose a task."),
		workItemVersion: z
			.string()
			.regex(/^\d+$/, "Enter a valid task version.")
			.transform(Number)
			.refine((value) => value >= 1, "Version must be at least 1."),
		proposalJson: z.string().refine((value) => {
			try {
				return proposalSchema.safeParse(JSON.parse(value)).success;
			} catch {
				return false;
			}
		}, "Enter valid proposal JSON."),
		authorityKey: z.string().trim(),
		customAuthorityKey: z.string().trim(),
		approverType: z.enum(["user", "tedi"]),
		approverId: z.string().trim().min(1, "Choose who should approve."),
		requestRationale: z
			.string()
			.trim()
			.min(1, "Explain why authority is needed."),
		expiresAt: z.date().nullable().refine(Boolean, "Choose an expiry."),
	})
	.refine((value) => Boolean(value.customAuthorityKey || value.authorityKey), {
		message: "Choose what the approval covers.",
		path: ["authorityKey"],
	});

export function WorkStartApprovalRequestForm({
	authorityOptions,
	onProposed,
}: {
	authorityOptions: PickerSource["options"];
	onProposed: () => void;
}) {
	const client = useQueryClient();
	const [mobileProposalOpen, setMobileProposalOpen] = useState(false);
	const propose = useMutation({
		mutationFn: (value: z.output<typeof approvalProposalSchema>) =>
			osApi.workApprovals.propose({
				workItemId: value.workItemId,
				workItemVersion: value.workItemVersion,
				proposal: proposalSchema.parse(JSON.parse(value.proposalJson)),
				authorityKey: value.customAuthorityKey || value.authorityKey,
				approverType: value.approverType,
				approverId: value.approverId,
				requestRationale: value.requestRationale,
				expiresAt: value.expiresAt?.toISOString() ?? "",
			}),
		onSuccess: async (_result, value) => {
			form.setFieldValue("proposalJson", "{}");
			form.setFieldValue("requestRationale", "");
			onProposed();
			await Promise.all([
				client.invalidateQueries({ queryKey: osQueryKeys.workApprovals() }),
				client.invalidateQueries({
					queryKey: workItemReadinessQueryOptions(value.workItemId).queryKey,
				}),
				client.invalidateQueries({
					queryKey: workSchedulerQueryOptions().queryKey,
				}),
			]);
		},
	});
	const form = useZodForm({
		schema: approvalProposalSchema,
		defaultValues: {
			workItemId: "",
			workItemVersion: "1",
			proposalJson: "{}",
			authorityKey: "",
			customAuthorityKey: "",
			approverType: "user",
			approverId: "",
			requestRationale: "",
			expiresAt: null,
		},
		validateOn: "submit",
		onSubmit: ({ value }) => propose.mutate(value),
	});
	const workItemPicker = useWorkItemOptions();
	const approverType = useStore(
		form.store,
		(state) => state.values.approverType,
	);
	const choosingPerson = approverType === "user";
	const requester = useQuery({
		...userProfileQueryOptions(),
		enabled: choosingPerson,
	});
	const { options: approverOptions } = usePrincipalOptions(
		approverType,
		choosingPerson ? requester.data?.id : undefined,
	);
	const requesterUnavailable = choosingPerson && !requester.data;
	const chosenItemId = useStore(form.store, (state) => state.values.workItemId);
	const chosenVersion = workItemPicker.versions.get(chosenItemId);
	useEffect(() => {
		if (chosenVersion)
			form.setFieldValue("workItemVersion", String(chosenVersion));
	}, [chosenVersion, form]);
	useEffect(() => {
		form.setFieldValue("approverId", "");
	}, [approverType, form]);
	return (
		<ResponsiveFormSurface
			collapse="always"
			title="Ask someone to approve a task"
			description="Send a new approval request to another person or tedi."
			mobileDescription="Send a new approval request to another person or tedi."
			mobileOpen={mobileProposalOpen}
			onMobileOpenChange={setMobileProposalOpen}
		>
			<form
				className="grid gap-3 md:grid-cols-2"
				onSubmit={(event) => {
					event.preventDefault();
					event.stopPropagation();
					void form.handleSubmit();
				}}
			>
				<FormField form={form} name="workItemId" label="Task">
					{(field) => (
						<FormPicker
							field={field}
							label="Choose a task"
							options={workItemPicker.options}
							status={workItemPicker.status}
							onRetry={workItemPicker.retry}
							onSearch={workItemPicker.onSearch}
						/>
					)}
				</FormField>
				<FormField
					form={form}
					name="authorityKey"
					label="What the approval covers"
				>
					{(field) => (
						<FormPicker
							field={field}
							label="Choose what it covers"
							options={authorityOptions}
						/>
					)}
				</FormField>
				<FormField form={form} name="approverId" label="Who should approve">
					{(field) => (
						<FormPicker
							key={approverType}
							field={field}
							label={
								approverType === "user" ? "Choose a person" : "Choose a tedi"
							}
							options={requesterUnavailable ? [] : approverOptions}
							status={
								requesterUnavailable
									? requester.isError
										? "error"
										: "loading"
									: undefined
							}
							onRetry={() => void requester.refetch()}
						/>
					)}
				</FormField>
				<FormField form={form} name="approverType" label="Approver is a">
					{(field, meta) => (
						<FormSelect field={field} {...meta}>
							<SelectItem value="user">Person</SelectItem>
							<SelectItem value="tedi">Tedi</SelectItem>
						</FormSelect>
					)}
				</FormField>
				<FormField form={form} name="expiresAt" label="Expiry">
					{(field, meta) => (
						<DateTimePicker
							id={meta.id}
							aria-label="Approval expiry"
							aria-describedby={meta.errorId ?? meta.descriptionId}
							aria-invalid={meta.invalid}
							min={new Date()}
							onChange={field.handleChange}
							value={field.state.value}
						/>
					)}
				</FormField>
				<FormField form={form} name="requestRationale" label="Why it is needed">
					{(field, meta) => <FormTextarea field={field} {...meta} />}
				</FormField>
				<Collapsible className="md:col-span-2">
					<CollapsibleDefaultTrigger>
						Advanced: custom approval type and details
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<div className="grid gap-3 pt-3 md:grid-cols-2">
							<FormField
								form={form}
								name="customAuthorityKey"
								label="Other approval type (technical name)"
							>
								{(field, meta) => <FormInput field={field} {...meta} />}
							</FormField>
							<FormField
								form={form}
								name="workItemVersion"
								label="Task version"
							>
								{(field, meta) => <FormInput field={field} {...meta} />}
							</FormField>
							<FormField
								form={form}
								name="proposalJson"
								label="Extra details (JSON)"
							>
								{(field, meta) => (
									<FormTextarea
										field={field}
										{...meta}
										className="min-h-32 font-mono"
									/>
								)}
							</FormField>
						</div>
					</CollapsibleDefaultContent>
				</Collapsible>
				<Button
					className="md:col-span-2"
					disabled={propose.isPending}
					type="submit"
				>
					Send request
				</Button>
				<ApprovalRequestError error={propose.error} />
			</form>
		</ResponsiveFormSurface>
	);
}
