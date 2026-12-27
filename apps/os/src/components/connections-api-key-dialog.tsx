import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
import { useForm, useStore } from "@tanstack/react-form";
import { isImeComposing } from "@/lib/keyboard";
import { FormInput } from "@/components/forms/form-input";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { FormField } from "@/components/kumo/forms/form-field";
import { SensitiveInput } from "@/components/kumo/sensitive-input";
import { Text } from "@/components/kumo/text";

export function ApiKeyConnectDialog({
	provider,
	isPending,
	failure,
	onCancel,
	onSave,
}: {
	provider: ConnectionProvider | null;
	isPending: boolean;
	failure?: string;
	onCancel: () => void;
	onSave: (
		payload: { apiKey: string } | { credentialFields: Record<string, string> },
	) => void;
}) {
	const inputFields = provider?.credentialProfile?.inputFields ?? [];
	const hasStructuredFields = inputFields.length > 0;
	const form = useForm({
		defaultValues: {
			apiKey: "",
			values: inputFields.map((field) => field.defaultValue ?? ""),
		},
		onSubmit: ({ value }) => {
			if (isPending) return;
			if (hasStructuredFields) {
				const ready = inputFields.every(
					(field, index) =>
						field.required === false || Boolean(value.values[index]?.trim()),
				);
				if (!ready) return;
				onSave({
					credentialFields: Object.fromEntries(
						inputFields.map((field, index) => [
							field.name,
							value.values[index]?.trim() ?? "",
						]),
					),
				});
				return;
			}
			const trimmed = value.apiKey.trim();
			if (!trimmed) return;
			onSave({ apiKey: trimmed });
		},
	});
	const values = useStore(form.store, (state) => state.values);
	const hasCredential = hasStructuredFields
		? inputFields.every(
				(field, index) =>
					field.required === false || Boolean(values.values[index]?.trim()),
			)
		: Boolean(values.apiKey.trim());

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onCancel();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{`Connect ${provider?.name ?? "Service"}`}</DialogTitle>
					<DialogDescription>
						Tedix stores the key encrypted and uses it only for this connection.
					</DialogDescription>
				</DialogHeader>

				<form
					className="space-y-4"
					onSubmit={(event) => {
						event.preventDefault();
						void form.handleSubmit();
					}}
				>
					<div className="space-y-4">
						{hasStructuredFields ? (
							inputFields.map((inputField, index) => (
								<FormField
									key={inputField.name}
									form={form}
									name={`values[${index}]`}
									label={inputField.label}
									description={inputField.helpText}
									optional={inputField.required === false}
								>
									{(field, meta) =>
										inputField.type === "text" ? (
											<FormInput
												field={field}
												{...meta}
												type="text"
												placeholder={inputField.placeholder}
												onKeyDown={(event) => {
													if (event.key === "Enter" && isImeComposing(event)) {
														event.preventDefault();
													}
												}}
												autoComplete="off"
												autoFocus={index === 0}
											/>
										) : (
											<SensitiveInput
												id={meta.id}
												aria-labelledby={`${meta.id}-label`}
												aria-invalid={meta.invalid || undefined}
												aria-describedby={meta.descriptionId}
												aria-errormessage={meta.errorId}
												placeholder={inputField.placeholder}
												value={(field.state.value ?? "") as string}
												onValueChange={field.handleChange}
												onKeyDown={(event) => {
													if (event.key === "Enter" && !isImeComposing(event)) {
														event.preventDefault();
														void form.handleSubmit();
													}
												}}
												autoComplete="off"
												autoFocus={index === 0}
											/>
										)
									}
								</FormField>
							))
						) : (
							<FormField
								form={form}
								name="apiKey"
								label="API key"
								description={
									provider?.credentialProfile?.helpText ??
									"To use multiple project keys, create a separate connection for each project."
								}
							>
								{(field, meta) => (
									<SensitiveInput
										id={meta.id}
										aria-labelledby={`${meta.id}-label`}
										aria-invalid={meta.invalid || undefined}
										aria-describedby={meta.descriptionId}
										aria-errormessage={meta.errorId}
										placeholder="Enter your API key..."
										value={(field.state.value ?? "") as string}
										onValueChange={field.handleChange}
										onKeyDown={(event) => {
											if (event.key === "Enter" && !isImeComposing(event)) {
												event.preventDefault();
												void form.handleSubmit();
											}
										}}
										autoComplete="off"
										autoFocus
									/>
								)}
							</FormField>
						)}
						{hasStructuredFields ? (
							<Text role="body" tone="secondary">
								{provider?.credentialProfile?.helpText ??
									"To use multiple project keys, create a separate connection for each project."}
							</Text>
						) : null}
					</div>
					{failure && (
						<Alert variant="destructive">
							<AlertDescription>{failure}</AlertDescription>
						</Alert>
					)}
					<DialogFooter>
						<Button
							type="submit"
							className="w-full sm:w-auto"
							loading={isPending}
							disabled={isPending || !hasCredential}
						>
							Save key
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
