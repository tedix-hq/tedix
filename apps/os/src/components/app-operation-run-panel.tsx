import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { useId, useMemo, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { CodeBlock } from "@/components/kumo/code";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import {
	buildOperationInput,
	type OperationField,
	type OperationFormValues,
	operationFields,
} from "@/lib/app-operation-form";
import { osQuery } from "@/lib/os-query-options";
import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";
import { appOperationsQueryOptions } from "@/lib/query-options/workspace-apps";

type Asked = { input: Record<string, JsonValue> };

class AppRevisionMismatchError extends Error {}

type Operation = {
	name: string;
	effect: "read" | "write" | "destructive";
	input: Record<string, unknown>;
};

const CONFIRM_COPY = {
	write: "This operation writes. Check the input below before it runs.",
	destructive:
		"This operation destroys data. It cannot be undone from here. Check the input below before it runs.",
} as const;

function FieldControl({
	field,
	id,
	value,
	invalid,
	onChange,
}: {
	field: OperationField;
	id: string;
	value: string | boolean | undefined;
	invalid: boolean;
	onChange: (value: string | boolean) => void;
}) {
	const describedBy = invalid ? `${id}-error` : undefined;
	if (field.kind === "boolean")
		return (
			<Checkbox
				label={field.name}
				aria-invalid={invalid}
				aria-describedby={describedBy}
				checked={value === true}
				onCheckedChange={(checked) => onChange(checked)}
			/>
		);
	if (field.kind === "enum")
		return (
			<Select
				value={typeof value === "string" ? value : ""}
				onValueChange={(next) => onChange(next ?? "")}
			>
				<SelectTrigger
					id={id}
					aria-label={field.name}
					aria-invalid={invalid}
					aria-describedby={describedBy}
				>
					<SelectValue placeholder="Choose one">
						{typeof value === "string" && value ? value : null}
					</SelectValue>
				</SelectTrigger>
				<SelectContent>
					{field.options.map((option) => (
						<SelectItem key={String(option)} value={String(option)}>
							{String(option)}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		);
	if (field.kind === "json")
		return (
			<Textarea
				id={id}
				aria-label={field.name}
				aria-invalid={invalid}
				aria-describedby={describedBy}
				value={typeof value === "string" ? value : ""}
				onChange={(event) => onChange(event.target.value)}
				placeholder="JSON"
			/>
		);
	return (
		<Input
			id={id}
			aria-label={field.name}
			aria-invalid={invalid}
			aria-describedby={describedBy}
			inputMode={field.kind === "string" ? undefined : "decimal"}
			value={typeof value === "string" ? value : ""}
			onChange={(event) => onChange(event.target.value)}
		/>
	);
}

/**
 * Run one declared operation from a form built from its input schema.
 * Operations that write or destroy ask first; the server still checks the
 * input against the schema and its refusal is shown against the form.
 */
export function AppOperationRunPanel({
	workspaceId,
	gadgetId,
	revisionId,
	operation,
}: {
	workspaceId: string;
	gadgetId: string;
	revisionId: string;
	operation: Operation;
}) {
	const queryClient = useQueryClient();
	const formId = useId();
	const fields = useMemo(
		() => operationFields(operation.input),
		[operation.input],
	);
	const [open, setOpen] = useState(false);
	const [values, setValues] = useState<OperationFormValues>({});
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [asked, setAsked] = useState<Asked | null>(null);

	const run = useMutation({
		mutationFn: async ({ input }: Asked) => {
			const session = await osApi.osAppRuntime.open({ workspaceId, gadgetId });
			if (session.revisionId !== revisionId)
				throw new AppRevisionMismatchError(
					"This app changed since the list loaded. Review the reloaded operations before running one.",
				);
			return osApi.osAppRuntime.invokeOperation({
				workspaceId,
				gadgetId,
				session: session.session,
				name: operation.name,
				input,
			});
		},
		onSuccess: async () => {
			setAsked(null);
			if (operation.effect !== "read")
				await Promise.all([
					queryClient.invalidateQueries({
						queryKey: osQuery.osAppRuntime.listStorage.key(),
					}),
					queryClient.invalidateQueries({
						queryKey: osQuery.osGadgetState.key(),
					}),
				]);
		},
		onError: (error) => {
			if (error instanceof AppRevisionMismatchError) {
				setAsked(null);
				toast.warning(error.message);
				void queryClient.invalidateQueries({
					queryKey: appOperationsQueryOptions(workspaceId, gadgetId).queryKey,
					exact: true,
				});
			} else if (orpcErrorCode(error) === "BAD_REQUEST") {
				setAsked(null);
			}
		},
	});

	function submit() {
		const built = buildOperationInput(fields, values);
		setErrors(built.ok ? {} : built.errors);
		if (!built.ok) return;
		const request = { input: built.input };
		if (operation.effect === "read") run.mutate(request);
		else {
			run.reset();
			setAsked(request);
		}
	}

	if (!open)
		return (
			<div>
				<Button variant="outline" size="sm" onClick={() => setOpen(true)}>
					Run
				</Button>
			</div>
		);
	const revisionMismatch = run.error instanceof AppRevisionMismatchError;
	const rejected =
		run.error && orpcErrorCode(run.error) === "BAD_REQUEST"
			? errorMessage(run.error)
			: null;
	return (
		<form
			className="flex flex-col gap-3 border-t border-kumo-line pt-3"
			aria-label={`Run ${operation.name}`}
			noValidate
			onSubmit={(event) => {
				event.preventDefault();
				submit();
			}}
		>
			{fields.map((field) => {
				const id = `${formId}-${field.name}`;
				return (
					<div key={field.name} className="flex flex-col gap-1">
						{field.kind === "boolean" ? null : (
							<Label htmlFor={id}>
								{field.name}
								{field.required ? "" : " (optional)"}
							</Label>
						)}
						<FieldControl
							field={field}
							id={id}
							value={values[field.name]}
							invalid={errors[field.name] !== undefined}
							onChange={(value) =>
								setValues((current) => ({ ...current, [field.name]: value }))
							}
						/>
						{field.description ? (
							<Text as="p" role="caption" tone="secondary">
								{field.description}
							</Text>
						) : null}
						{errors[field.name] ? (
							<Text as="p" role="caption" tone="error" id={`${id}-error`}>
								{errors[field.name]}
							</Text>
						) : null}
					</div>
				);
			})}
			{rejected ? (
				<Alert variant="destructive">
					<AlertDescription>
						The app rejected this input: {rejected}
					</AlertDescription>
				</Alert>
			) : run.error && !asked && !revisionMismatch ? (
				<Alert variant="destructive">
					<AlertDescription>{errorMessage(run.error)}</AlertDescription>
				</Alert>
			) : null}
			{run.isSuccess ? (
				<div className="flex flex-col gap-1" aria-live="polite">
					<Text as="p" role="label">
						Result
					</Text>
					<CodeBlock
						className="max-h-96 overflow-auto"
						code={JSON.stringify(run.data.result, null, 2) ?? "null"}
						lang="json"
						showCopyButton
					/>
				</div>
			) : null}
			<div className="flex gap-2">
				<Button
					type="submit"
					size="sm"
					disabled={revisionMismatch}
					loading={run.isPending && !asked}
				>
					{operation.effect === "read" ? "Run operation" : "Review and run"}
				</Button>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					disabled={run.isPending}
					onClick={() => {
						setOpen(false);
						setErrors({});
						run.reset();
					}}
				>
					Close
				</Button>
			</div>
			<ConfirmDialog
				open={asked !== null}
				onOpenChange={(next) => !next && setAsked(null)}
				title={`Run ${operation.name}?`}
				description={
					operation.effect === "read" ? "" : CONFIRM_COPY[operation.effect]
				}
				confirmLabel="Run"
				pendingLabel="Running…"
				retryLabel="Try again"
				destructive={operation.effect === "destructive"}
				isPending={run.isPending}
				error={revisionMismatch ? undefined : run.error}
				onConfirm={() => asked && run.mutate(asked)}
			>
				<CodeBlock
					className="max-h-60 overflow-auto"
					code={JSON.stringify(asked?.input ?? {}, null, 2)}
					lang="json"
				/>
			</ConfirmDialog>
		</form>
	);
}
