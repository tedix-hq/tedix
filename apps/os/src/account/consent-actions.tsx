import { useEffect, useRef, useState } from "react";
import { LoadingArea } from "@/components/loading-area";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Checkbox } from "@/components/kumo/checkbox";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import {
	ConsentOrganizationChips,
	ConsentReviewPermissions,
} from "@/account/consent-controls";
import type { useInboundConsentApi } from "@/account/consent-session";
import type { DescopeFlowNext } from "@/shared/descope-byos-contract";
import type { ConsentPermission } from "@/shared/consent-permissions";
import {
	advanceInboundConsentFlow,
	inboundConsentDecisionError,
} from "./inbound-consent-errors";
import { consentForm } from "./inbound-consent-scopes";

type ConsentOrganization = { id: string; name: string };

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
	onCancel,
	onChooseOrganizations,
}: {
	submitting: "authorize" | "cancel" | null;
	consentOptionsLoaded: boolean;
	onCancel: () => void;
	onChooseOrganizations: () => void;
}) {
	return (
		<div className="flex flex-wrap justify-end gap-2 border-kumo-line border-t pt-3">
			<Button
				variant="outline"
				disabled={Boolean(submitting)}
				loading={submitting === "cancel"}
				onClick={onCancel}
			>
				Cancel
			</Button>
			<Button
				disabled={Boolean(submitting) || !consentOptionsLoaded}
				onClick={onChooseOrganizations}
			>
				Choose organizations
			</Button>
		</div>
	);
}

export function ConsentOrganizationsStep({
	selectedTenantIds,
	setSelectedTenantIds,
	selectedOrganizations,
	selectedOrganizationsValid,
	visibleOrganizations,
	bulkOrganizationIds,
	organizationSearch,
	setOrganizationSearch,
	organizationsLoading,
	directoryLoading,
	organizationsError,
	directoryError,
	submitting,
	onRetry,
	onBack,
	onReview,
}: {
	selectedTenantIds: string[];
	setSelectedTenantIds: (
		update: string[] | ((current: string[]) => string[]),
	) => void;
	selectedOrganizations: ConsentOrganization[];
	selectedOrganizationsValid: boolean;
	visibleOrganizations: ConsentOrganization[];
	bulkOrganizationIds: string[];
	organizationSearch: string;
	setOrganizationSearch: (value: string) => void;
	organizationsLoading: boolean;
	directoryLoading: boolean;
	organizationsError: boolean;
	directoryError: boolean;
	submitting: "authorize" | "cancel" | null;
	onRetry: () => void;
	onBack: () => void;
	onReview: () => void;
}) {
	const searchTerm = organizationSearch.trim().toLowerCase();
	const matchingOrganizations = visibleOrganizations.filter((organization) =>
		organization.name.toLowerCase().includes(searchTerm),
	);
	return (
		<>
			<Text role="label" tone="secondary">
				{selectedTenantIds.length} selected · Up to 10
			</Text>
			<ConsentOrganizationChips organizations={selectedOrganizations} />
			{visibleOrganizations.length > 0 ? (
				<Input
					type="search"
					aria-label="Search organizations"
					placeholder="Search organizations…"
					value={organizationSearch}
					onChange={(event) => setOrganizationSearch(event.target.value)}
				/>
			) : null}
			{!searchTerm ? (
				<div className="flex flex-wrap gap-2">
					<Button
						variant="outline"
						disabled={
							bulkOrganizationIds.length === 0 ||
							JSON.stringify(bulkOrganizationIds).length > 500 ||
							Boolean(submitting)
						}
						onClick={() => setSelectedTenantIds(bulkOrganizationIds)}
					>
						{visibleOrganizations.length > 10
							? "Select first 10"
							: "Select all current"}
					</Button>
					<Button
						variant="ghost"
						disabled={selectedTenantIds.length === 0 || Boolean(submitting)}
						onClick={() => setSelectedTenantIds([])}
					>
						Clear selection
					</Button>
				</div>
			) : null}
			<Text role="body" tone="secondary">
				Organizations you join later are not included.
			</Text>
			{organizationsLoading || directoryLoading ? (
				<LoadingArea
					className="h-20"
					size="base"
					label="Loading your organizations"
				/>
			) : null}
			{organizationsError || directoryError ? (
				<Text role="body" tone="error">
					Could not load your organizations. Please try again.
				</Text>
			) : null}
			{organizationsError || directoryError ? (
				<Button variant="outline" onClick={onRetry}>
					Retry
				</Button>
			) : null}
			{matchingOrganizations.length > 0 ? (
				<Surface className="grid max-h-80 gap-3 overflow-y-auto p-3">
					{matchingOrganizations.map((organization) => (
						<Checkbox
							key={organization.id}
							checked={selectedTenantIds.includes(organization.id)}
							disabled={
								Boolean(submitting) ||
								(!selectedTenantIds.includes(organization.id) &&
									selectedTenantIds.length >= 10)
							}
							onCheckedChange={(checked) =>
								setSelectedTenantIds((current) =>
									checked
										? current.includes(organization.id)
											? current
											: [...current, organization.id]
										: current.filter((id) => id !== organization.id),
								)
							}
							label={
								<span className="min-w-0 wrap-anywhere">
									{organization.name}
								</span>
							}
						/>
					))}
				</Surface>
			) : null}
			{visibleOrganizations.length > 0 && matchingOrganizations.length === 0 ? (
				<Text role="body" tone="secondary">
					No organizations match your search.
				</Text>
			) : null}
			{!organizationsLoading &&
			!directoryLoading &&
			!organizationsError &&
			!directoryError &&
			visibleOrganizations.length === 0 ? (
				<Text role="body" tone="error">
					No eligible organizations were found for this account.
				</Text>
			) : null}
			<div className="flex flex-wrap justify-end gap-2 border-kumo-line border-t pt-3">
				<Button variant="outline" onClick={onBack}>
					Back
				</Button>
				<Button
					disabled={
						selectedTenantIds.length === 0 ||
						!selectedOrganizationsValid ||
						selectedTenantIds.length > 10 ||
						JSON.stringify(selectedTenantIds).length > 500
					}
					onClick={onReview}
				>
					Review access
				</Button>
			</div>
		</>
	);
}

export function ConsentReviewStep({
	selectedOrganizations,
	approvedPermissions,
	submitting,
	canAuthorize,
	onEditOrganizations,
	onEditPermissions,
	onCancel,
	onAuthorize,
}: {
	selectedOrganizations: ConsentOrganization[];
	approvedPermissions: ConsentPermission[];
	submitting: "authorize" | "cancel" | null;
	canAuthorize: boolean;
	onEditOrganizations: () => void;
	onEditPermissions: () => void;
	onCancel: () => void;
	onAuthorize: () => void;
}) {
	return (
		<>
			<Text role="body" tone="secondary">
				Authorizing gives this application the access shown below. You can
				manage it later in Connected applications.
			</Text>
			<Surface className="grid gap-1 p-3">
				<div className="flex items-center justify-between gap-2">
					<Text as="h3" role="body" weight="semibold">
						Organization access
					</Text>
					<Button
						variant="ghost"
						size="sm"
						aria-label="Edit organization access"
						disabled={Boolean(submitting)}
						onClick={onEditOrganizations}
					>
						Edit
					</Button>
				</div>
				<ConsentOrganizationChips organizations={selectedOrganizations} />
			</Surface>
			<div className="flex items-center justify-between gap-2">
				<Text as="h3" role="body" weight="semibold">
					Permissions
				</Text>
				<Button
					variant="ghost"
					size="sm"
					aria-label="Edit permissions"
					disabled={Boolean(submitting)}
					onClick={onEditPermissions}
				>
					Edit
				</Button>
			</div>
			{approvedPermissions.length > 0 ? (
				<ConsentReviewPermissions permissions={approvedPermissions} />
			) : (
				<Text role="body" tone="error">
					Choose at least one permission to authorize this application.
				</Text>
			)}
			<div className="flex flex-wrap justify-end gap-2 border-kumo-line border-t pt-3">
				<Button
					variant="ghost"
					disabled={Boolean(submitting)}
					onClick={onEditOrganizations}
				>
					Back
				</Button>
				<Button
					variant="outline"
					disabled={Boolean(submitting)}
					loading={submitting === "cancel"}
					onClick={onCancel}
				>
					{submitting === "cancel" ? "Cancelling…" : "Cancel"}
				</Button>
				<Button
					disabled={Boolean(submitting) || !canAuthorize}
					loading={submitting === "authorize"}
					onClick={onAuthorize}
				>
					{submitting === "authorize" ? "Authorizing…" : "Authorize"}
				</Button>
			</div>
		</>
	);
}
