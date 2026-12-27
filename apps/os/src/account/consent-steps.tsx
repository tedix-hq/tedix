import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Input } from "@/components/kumo/input";
import { Radio } from "@/components/kumo/radio";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import type { ConsentPermission } from "@/shared/consent-permissions";
import {
	ConsentOrganizationChips,
	ConsentReviewPermissions,
} from "./consent-controls";

type ConsentOrganization = { id: string; name: string };

export function ConsentOrganizationsStep({
	organizationLimit,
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
	organizationLimit: number;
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
	const single = organizationLimit === 1;
	return (
		<>
			<Text role="label" tone="secondary">
				{single
					? "This application can use one organization."
					: `${selectedTenantIds.length} selected · Up to ${organizationLimit}`}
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
			{!searchTerm && !single ? (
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
			{!single ? (
				<Text role="body" tone="secondary">
					Organizations you join later are not included.
				</Text>
			) : null}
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
					Try again
				</Button>
			) : null}
			{matchingOrganizations.length > 0 && single ? (
				<Radio.Group
					legend="Organization"
					className="min-w-0 [&_[data-kumo-part=items]]:max-h-80 [&_[data-kumo-part=items]]:overflow-y-auto"
					value={selectedTenantIds[0] ?? ""}
					onValueChange={(id) => setSelectedTenantIds([id])}
					disabled={Boolean(submitting)}
				>
					{matchingOrganizations.map((organization) => (
						<Radio.Item
							key={organization.id}
							value={organization.id}
							label={<span className="wrap-anywhere">{organization.name}</span>}
						/>
					))}
				</Radio.Group>
			) : null}
			{matchingOrganizations.length > 0 && !single ? (
				<Surface className="grid max-h-80 gap-3 overflow-y-auto p-3">
					{matchingOrganizations.map((organization) => (
						<Checkbox
							key={organization.id}
							checked={selectedTenantIds.includes(organization.id)}
							disabled={
								Boolean(submitting) ||
								(!selectedTenantIds.includes(organization.id) &&
									selectedTenantIds.length >= organizationLimit)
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
						selectedTenantIds.length > organizationLimit ||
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
