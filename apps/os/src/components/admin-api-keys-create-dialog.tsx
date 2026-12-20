/**
 * Admin › API keys create dialog: the form, the review step and the step-up
 * gated create call. The raw key is handed to `onCreated`, never stored here.
 */

import { useStore } from "@tanstack/react-form";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import {
	apiKeyFormSchema,
	createKeyDraft,
	CreateKeyFields,
	createKeyFormDefaults,
	CreateKeySummary,
} from "@/components/admin-api-keys-create-form";
import {
	CREATE_API_KEY_STEP_UP_INTENT,
	type CreateKeyDraft,
} from "@/components/admin-api-keys-model";
import type { ApiKeyDraft } from "@/components/api-keys-webmcp-tools";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { getAuthenticatedOsApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { useStepUpAuth } from "@/lib/step-up-auth";

export function CreateKeyDialog({
	descopeTenantId,
	organizationId,
	resume,
	initialDraft,
	onCreated,
	onCancel,
}: {
	descopeTenantId?: string;
	organizationId: string;
	resume: CreateKeyDraft | null;
	initialDraft: ApiKeyDraft | null;
	onCreated: (rawKey: string, name: string) => void;
	onCancel: () => void;
}) {
	const [expirationPickerOpen, setExpirationPickerOpen] = useState(false);
	const [reviewing, setReviewing] = useState(false);
	const [stepUpFailure, setStepUpFailure] = useState<string | null>(null);
	const { requireStepUp, StepUpDialog } = useStepUpAuth({
		tenantId: descopeTenantId,
		description: "Creating an API key requires re-authentication to proceed.",
		localTitle: "Create this API key?",
		onFailure: (message) => setStepUpFailure(message),
		intentKey: CREATE_API_KEY_STEP_UP_INTENT,
		autoResume: resume !== null,
		onResume: (steppedUpToken) => {
			if (resume) mutation.mutate({ steppedUpToken, input: resume });
		},
	});

	const form = useZodForm({
		schema: apiKeyFormSchema,
		defaultValues: createKeyFormDefaults(resume, initialDraft),
		validateOn: "submit",
		onSubmit: ({ value }) => {
			if (!reviewing) {
				setReviewing(true);
				return;
			}
			setStepUpFailure(null);
			const input = createKeyDraft(value);
			requireStepUp(
				(steppedUpToken) => mutation.mutate({ steppedUpToken, input }),
				input,
			);
		},
	});
	const values = useStore(form.store, (state) => state.values);

	const mutation = useMutation({
		mutationFn: ({
			steppedUpToken,
			input,
		}: {
			steppedUpToken: string;
			input: CreateKeyDraft;
		}) =>
			getAuthenticatedOsApi(steppedUpToken).organizations.createApiKey({
				organizationId,
				...input,
			}),
		onSuccess: (result) => onCreated(result.rawKey, result.apiKey.name),
	});

	return (
		<Dialog open onOpenChange={(open) => !open && onCancel()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Create API key</DialogTitle>
					<DialogDescription>
						The key will only be shown once. Store it securely.
					</DialogDescription>
				</DialogHeader>

				<div className="space-y-4">
					{reviewing ? (
						<CreateKeySummary values={values} />
					) : (
						<CreateKeyFields
							form={form}
							values={values}
							expirationPickerOpen={expirationPickerOpen}
							onExpirationPickerOpenChange={setExpirationPickerOpen}
						/>
					)}

					{mutation.isError || stepUpFailure ? (
						<Alert variant="destructive">
							<AlertTitle>The key was not created</AlertTitle>
							<AlertDescription>
								{stepUpFailure ??
									errorMessage(mutation.error, "Failed to create API key")}
							</AlertDescription>
						</Alert>
					) : null}
				</div>

				<DialogFooter>
					<Button
						onClick={() => (reviewing ? setReviewing(false) : onCancel())}
						variant="outline"
					>
						{reviewing ? "Edit token" : "Cancel"}
					</Button>
					<Button
						disabled={
							!values.name.trim() ||
							values.scopes.length === 0 ||
							mutation.isPending
						}
						onClick={() => {
							void form.handleSubmit();
						}}
					>
						{mutation.isPending
							? "Creating…"
							: reviewing
								? "Create token"
								: "Continue to summary"}
					</Button>
				</DialogFooter>
			</DialogContent>
			<StepUpDialog />
		</Dialog>
	);
}
