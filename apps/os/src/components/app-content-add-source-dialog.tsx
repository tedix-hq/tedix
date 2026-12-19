import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus } from "@phosphor-icons/react";
import { useState } from "react";
import { toast } from "@/components/kumo/toast";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { SelectItem } from "@/components/kumo/select";
import {
	SOURCE_TYPE_LABELS,
	SOURCE_TYPES,
	type SourceType,
} from "./app-content-source-types";
import { osApi } from "@/lib/api";
import { APPS_MANAGE_DENIED_REASON } from "@/lib/app-permissions";
import { osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";

const AddSourceSchema = z.object({
	sourceUrl: z.string().url("Must be a valid URL"),
	sourceType: z.enum(SOURCE_TYPES).default("webpage"),
	title: z.string().max(200).optional().or(z.literal("")),
});

export function AddSourceDialog({
	appId,
	canManage,
	buttonVariant = "default",
}: {
	appId: string;
	canManage: boolean;
	buttonVariant?: "default" | "outline";
}) {
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);

	const addMutation = useMutation({
		mutationFn: (values: {
			sourceUrl: string;
			sourceType: SourceType;
			title?: string;
		}) =>
			osApi.content.addSource({
				appId,
				sourceUrl: values.sourceUrl,
				sourceType: values.sourceType,
				title: values.title || undefined,
			}),
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.appContentSources(),
			});
			toast.success("Source added");
			handleOpenChange(false);
		},
	});

	const form = useZodForm({
		schema: AddSourceSchema,
		defaultValues: {
			sourceUrl: "",
			sourceType: "webpage" as const,
			title: "",
		},
		onSubmit: ({ value }) => {
			addMutation.mutate(value);
		},
	});

	function handleOpenChange(next: boolean) {
		setOpen(next);
		if (!next) {
			addMutation.reset();
			form.reset();
		}
	}

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogTrigger
				render={
					<Button
						variant={buttonVariant}
						size="sm"
						disabled={!canManage}
						title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
						icon={<Plus size={14} />}
					/>
				}
			>
				Add source
			</DialogTrigger>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle>Add content source</DialogTitle>
				</DialogHeader>
				<form
					onSubmit={(event) => {
						event.preventDefault();
						event.stopPropagation();
						form.handleSubmit();
					}}
					className="space-y-4"
				>
					<FormField form={form} name="sourceUrl" label="URL">
						{(field, meta) => (
							<FormInput
								field={field}
								id={meta.id}
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
								placeholder="https://docs.example.com"
							/>
						)}
					</FormField>

					<FormField form={form} name="sourceType" label="Source type">
						{(field, meta) => (
							<FormSelect
								field={field}
								id={meta.id}
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
								placeholder="Select type"
							>
								{SOURCE_TYPES.map((type) => (
									<SelectItem key={type} value={type}>
										{SOURCE_TYPE_LABELS[type]}
									</SelectItem>
								))}
							</FormSelect>
						)}
					</FormField>

					<FormField form={form} name="title" label="Title" optional>
						{(field, meta) => (
							<FormInput
								field={field}
								id={meta.id}
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
								placeholder="Documentation"
							/>
						)}
					</FormField>

					{addMutation.isError ? (
						<Alert variant="destructive">
							<AlertDescription>
								{errorMessage(
									addMutation.error,
									"The source could not be added.",
								)}
							</AlertDescription>
						</Alert>
					) : null}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={() => handleOpenChange(false)}
						>
							Cancel
						</Button>
						<form.Subscribe selector={(state) => state.canSubmit}>
							{(canSubmit) => (
								<Button
									type="submit"
									disabled={!canSubmit || addMutation.isPending}
								>
									{addMutation.isPending ? "Adding..." : "Add source"}
								</Button>
							)}
						</form.Subscribe>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
