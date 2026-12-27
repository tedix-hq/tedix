import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import type { useInboundConsentApi } from "@/account/consent-session";
import type { DescopeFlowNext } from "@/shared/descope-byos-contract";
import type { ConsentPermission } from "@/shared/consent-permissions";
import {
	advanceInboundConsentFlow,
	inboundConsentDecisionError,
} from "./inbound-consent-errors";
import { consentForm } from "./inbound-consent-scopes";

export { ConsentOrganizationsStep, ConsentReviewStep } from "./consent-steps";

export function useConsentDecision({
	next,
	context,
	clientId,
	resourceUrl,
	consentApi,
	canAuthorize,
	approvedPermissions,
	selectedTenantIds,
	onFlowError,
}: {
	next: DescopeFlowNext;
	context: Record<string, unknown>;
	clientId: string | null;
	resourceUrl: string | null;
	consentApi: ReturnType<typeof useInboundConsentApi>["consentApi"];
	canAuthorize: boolean;
	approvedPermissions: ConsentPermission[];
	selectedTenantIds: string[];
	onFlowError: (error: unknown) => void;
}) {
	const [submitting, setSubmitting] = useState<"authorize" | "cancel" | null>(
		null,
	);
	const submissionStarted = useRef(false);
	const [completionDelayed, setCompletionDelayed] = useState(false);
	const [decisionError, setDecisionError] = useState<string | null>(null);
	useEffect(() => {
		if (!submitting) return;
		const timeout = window.setTimeout(() => setCompletionDelayed(true), 15_000);
		return () => window.clearTimeout(timeout);
	}, [submitting]);
	const continueFlow = async (
		kind: "authorize" | "cancel",
		interactionId: string,
	) => {
		if (submissionStarted.current) return;
		if (kind === "authorize" && !canAuthorize) return;
		submissionStarted.current = true;
		setSubmitting(kind);
		setDecisionError(null);
		let consentRevision: string | undefined;
		if (kind === "authorize") {
			if (!clientId || !resourceUrl) {
				setDecisionError(
					"This access request is incomplete. Return to the application and try again.",
				);
				submissionStarted.current = false;
				setSubmitting(null);
				return;
			}
			try {
				if (kind === "authorize") {
					const staged = await consentApi.stageMultiOrgMcpConsent({
						clientId,
						resourceUrl,
						selectedTenantIds,
						approvedScopes: approvedPermissions
							.filter(
								(scope) => !["openid", "offline_access"].includes(scope.name),
							)
							.map((scope) => scope.name),
					});
					consentRevision = staged.revision;
				}
			} catch (error) {
				setDecisionError(inboundConsentDecisionError(error));
				submissionStarted.current = false;
				setSubmitting(null);
				return;
			}
		}
		const flowError = await advanceInboundConsentFlow(
			next,
			interactionId,
			consentForm(
				context,
				approvedPermissions,
				selectedTenantIds,
				consentRevision,
			),
		);
		if (flowError) onFlowError(flowError);
		// The SDK owns the following screens and redirect. Keep the interaction
		// disabled until this screen unmounts; resolving next is not CLI completion.
	};
	return { submitting, completionDelayed, decisionError, continueFlow };
}

export function ConsentDecisionStatus({
	decisionError,
	submitting,
	completionDelayed,
}: {
	decisionError: string | null;
	submitting: "authorize" | "cancel" | null;
	completionDelayed: boolean;
}) {
	return (
		<>
			{decisionError ? (
				<Text role="body" tone="error">
					{decisionError}
				</Text>
			) : null}
			{submitting ? (
				<div role="status">
					<Text role="body" tone="secondary">
						{submitting === "cancel"
							? completionDelayed
								? "Cancellation is taking longer than expected. Return to the application that requested access to check the result."
								: "Completing cancellation. Return to the application that requested access to check the result."
							: completionDelayed
								? "Authorization is taking longer than expected. Return to the application that requested access to check the result before starting a new login. Your consent may already have been recorded."
								: "Completing your request. Wait for the application that requested access to confirm authorization."}
					</Text>
				</div>
			) : null}
		</>
	);
}

export function ConsentPermissionsActions({
	submitting,
	consentOptionsLoaded,
	permissionsChosen,
	singleOrganization,
	onCancel,
	onChooseOrganizations,
}: {
	submitting: "authorize" | "cancel" | null;
	consentOptionsLoaded: boolean;
	permissionsChosen: boolean;
	singleOrganization: boolean;
	onCancel: () => void;
	onChooseOrganizations: () => void;
}) {
	return (
		<div className="flex flex-wrap items-center justify-end gap-2 border-kumo-line border-t pt-3">
			{consentOptionsLoaded && !permissionsChosen ? (
				<Text role="body" tone="secondary">
					Choose at least one permission to continue.
				</Text>
			) : null}
			<Button
				variant="outline"
				disabled={Boolean(submitting)}
				loading={submitting === "cancel"}
				onClick={onCancel}
			>
				Cancel
			</Button>
			<Button
				disabled={
					Boolean(submitting) || !consentOptionsLoaded || !permissionsChosen
				}
				onClick={onChooseOrganizations}
			>
				{singleOrganization ? "Choose organization" : "Choose organizations"}
			</Button>
		</div>
	);
}
