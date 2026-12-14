import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import {
	PageSection,
	PageToolbar,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { ResponsiveFormSurface } from "@/components/kumo/responsive-form-surface";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { useState } from "react";
import type {
	AdminPaymentsSearch,
	PaymentStatusFilter,
	PaymentWindowHours,
} from "@/lib/admin-payments-search";
import { isImeComposing } from "@/lib/keyboard";

/**
 * Filters commit to the URL — the free-text fields hold a local draft and
 * commit on blur or Enter so each keystroke does not rewrite history and
 * re-run the route loader.
 */
export function PaymentsFilters({
	search,
	onSearchChange,
	droppedTediFilter,
}: {
	search: AdminPaymentsSearch;
	onSearchChange: (next: Partial<AdminPaymentsSearch>) => void;
	droppedTediFilter: boolean;
}) {
	const activeFilterCount = [
		search.status !== "all",
		Boolean(search.app),
		Boolean(search.tool),
		Boolean(search.tedi),
	].filter(Boolean).length;
	const [mobileFiltersOpen, setMobileFiltersOpen] = useState(
		() => activeFilterCount > 0,
	);
	const filterSummary = `Spend summary: ${paymentWindowLabel(search.hours)} · ${paymentStatusLabel(search.status)}${activeFilterCount > 0 ? ` · ${activeFilterCount} active` : ""}`;

	return (
		<PageSection>
			<ResponsiveFormSurface
				collapse="mobile"
				className="md:hidden"
				title="Filters"
				description={filterSummary}
				mobileOpen={mobileFiltersOpen}
				onMobileOpenChange={setMobileFiltersOpen}
			>
				<PaymentFilterControls
					idPrefix="mobile-"
					search={search}
					onSearchChange={onSearchChange}
					droppedTediFilter={droppedTediFilter}
				/>
			</ResponsiveFormSurface>

			<SectionHeader className="max-md:hidden">
				<SectionHeading>
					<SectionTitle>Filters</SectionTitle>
					<SectionDescription>
						Filter payments by status, app, tool or agent. The spending period
						changes only the totals above.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<Surface tier="panel" className="hidden p-3 md:block">
				<PaymentFilterControls
					idPrefix=""
					search={search}
					onSearchChange={onSearchChange}
					droppedTediFilter={droppedTediFilter}
				/>
			</Surface>
		</PageSection>
	);
}

function PaymentFilterControls({
	idPrefix,
	search,
	onSearchChange,
	droppedTediFilter,
}: {
	idPrefix: string;
	search: AdminPaymentsSearch;
	onSearchChange: (next: Partial<AdminPaymentsSearch>) => void;
	droppedTediFilter: boolean;
}) {
	return (
		<PageToolbar
			appearance="inline"
			className="grid grid-cols-1 items-start sm:grid-cols-2 lg:grid-cols-5 xl:grid xl:items-start"
		>
			<div className="min-w-0 space-y-1.5">
				<Label htmlFor={`${idPrefix}payment-time-window`}>
					Spending period
				</Label>
				<Select
					value={String(search.hours)}
					onValueChange={(value) =>
						onSearchChange({
							hours: Number(value) as PaymentWindowHours,
						})
					}
				>
					<SelectTrigger
						id={`${idPrefix}payment-time-window`}
						className="w-full"
					>
						<SelectValue>{paymentWindowLabel(search.hours)}</SelectValue>
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="24">Last 24 hours</SelectItem>
						<SelectItem value="168">Last 7 days</SelectItem>
						<SelectItem value="720">Last 30 days</SelectItem>
						<SelectItem value="2160">Last 90 days</SelectItem>
					</SelectContent>
				</Select>
			</div>
			<div className="min-w-0 space-y-1.5">
				<Label htmlFor={`${idPrefix}payment-status`}>Status</Label>
				<Select
					value={search.status}
					onValueChange={(value) =>
						onSearchChange({ status: value as PaymentStatusFilter })
					}
				>
					<SelectTrigger id={`${idPrefix}payment-status`} className="w-full">
						<SelectValue>{paymentStatusLabel(search.status)}</SelectValue>
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="all">All statuses</SelectItem>
						<SelectItem value="required">Required</SelectItem>
						<SelectItem value="settled">Settled</SelectItem>
						<SelectItem value="rejected">Rejected</SelectItem>
					</SelectContent>
				</Select>
			</div>
			<DraftFilterField
				id={`${idPrefix}payment-app`}
				label="App"
				placeholder="App name"
				value={search.app ?? ""}
				onCommit={(value) => onSearchChange({ app: value || undefined })}
			/>
			<DraftFilterField
				id={`${idPrefix}payment-tool`}
				label="Tool"
				placeholder="Tool name"
				value={search.tool ?? ""}
				onCommit={(value) => onSearchChange({ tool: value || undefined })}
			/>
			<DraftFilterField
				id={`${idPrefix}payment-tedi`}
				label="Agent"
				placeholder="Agent ID"
				value={search.tedi ?? ""}
				onCommit={(value) => onSearchChange({ tedi: value || undefined })}
				hint={
					droppedTediFilter
						? "This is not a valid agent ID, so the filter was not applied."
						: undefined
				}
			/>
		</PageToolbar>
	);
}

export function paymentWindowLabel(hours: PaymentWindowHours) {
	if (hours === 24) return "Last 24 hours";
	if (hours === 168) return "Last 7 days";
	if (hours === 720) return "Last 30 days";
	return "Last 90 days";
}

function paymentStatusLabel(status: PaymentStatusFilter) {
	if (status === "all") return "All statuses";
	return status.charAt(0).toUpperCase() + status.slice(1);
}

function DraftFilterField({
	id,
	label,
	placeholder,
	value,
	onCommit,
	hint,
}: {
	id: string;
	label: string;
	placeholder: string;
	value: string;
	onCommit: (value: string) => void;
	hint?: string;
}) {
	const [draft, setDraft] = useState(value);
	// Re-sync when the URL changes underneath (back/forward, shared link).
	const [lastValue, setLastValue] = useState(value);
	if (value !== lastValue) {
		setLastValue(value);
		setDraft(value);
	}
	const commit = () => {
		const trimmed = draft.trim();
		if (trimmed !== value) onCommit(trimmed);
	};
	return (
		<div className="min-w-0 space-y-1.5">
			<Label htmlFor={id}>{label}</Label>
			<Input
				id={id}
				aria-label={label}
				value={draft}
				onChange={(event) => setDraft(event.target.value)}
				onBlur={commit}
				onKeyDown={(event) => {
					if (event.key === "Enter" && !isImeComposing(event)) commit();
				}}
				placeholder={placeholder}
			/>
			{hint && (
				<Text role="label" tone="warning">
					{hint}
				</Text>
			)}
		</div>
	);
}
