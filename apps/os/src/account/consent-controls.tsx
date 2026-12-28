import { useId, type ReactNode } from "react";
import type { HumanConsentPreset } from "@tedix/mcp-shared/auth/consent-scopes";
import { Alert } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import type { ConsentPermission } from "@/shared/consent-permissions";
import { IDENTITY_JOURNEY_COPY } from "@/shared/identity-journey-copy";
import { ConsentPermissionGroups } from "@/account/consent-permission-groups";

export const CONSENT_STEPS = [
	{ id: "permissions", label: "Permissions", title: "Choose permissions" },
	{
		id: "organizations",
		label: "Organizations",
		title: IDENTITY_JOURNEY_COPY.workspaceSelection.title,
	},
	{ id: "review", label: "Review", title: "Review access" },
] as const;

export type ConsentStep = (typeof CONSENT_STEPS)[number]["id"];

export function ConsentProgress({ step }: { step: ConsentStep }) {
	return (
		<ol
			aria-label="Consent progress"
			role="list"
			className="flex flex-wrap gap-x-3 gap-y-1 sm:gap-x-5"
		>
			{CONSENT_STEPS.map(({ id, label }) => (
				<li
					className="border-b-2 border-transparent pb-1 aria-[current=step]:border-kumo-brand"
					key={id}
					aria-current={id === step ? "step" : undefined}
				>
					<Text
						as="span"
						role="label"
						tone={id === step ? "default" : "secondary"}
						weight={id === step ? "semibold" : undefined}
					>
						{label}
					</Text>
				</li>
			))}
		</ol>
	);
}

export function ConsentFooter({ children }: { children: ReactNode }) {
	return (
		<div className="flex flex-col gap-2 border-kumo-line border-t pt-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end max-sm:[&>button]:w-full">
			{children}
		</div>
	);
}

const PRESETS = {
	minimal: ["Minimal", "Sign in and find your organizations and workspaces."],
	read: ["Read only", "View data without making changes."],
	tasks: ["Run tasks", "View data, make changes, and use connected apps."],
	all: ["All", "Use all listed permissions, including any admin access."],
	custom: ["Custom", "Choose individual permissions below."],
} as const;

/** The name both access pages show for a choice. */
export const consentPresetName = (preset: HumanConsentPreset) =>
	PRESETS[preset][0];

export function ConsentPresets({
	options,
	value,
	onChange,
	disabled,
}: {
	options: readonly HumanConsentPreset[];
	/** Null until the person chooses, when no level can be preselected. */
	value: HumanConsentPreset | null;
	onChange: (preset: HumanConsentPreset) => void;
	disabled?: boolean;
}) {
	const id = useId();
	return (
		<section aria-labelledby={id} className="grid gap-2">
			<Text as="h2" id={id} role="body" weight="semibold">
				Access level
			</Text>
			<Surface className="divide-y divide-kumo-line">
				{options.map((preset) => (
					<div
						key={preset}
						className="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-2 px-2 py-2 sm:grid-cols-[7rem_minmax(0,1fr)] sm:gap-3 sm:px-3"
					>
						<Button
							type="button"
							className="w-full"
							variant={value === preset ? "default" : "ghost"}
							aria-pressed={value === preset}
							aria-describedby={`${id}-${preset}`}
							disabled={disabled}
							onClick={() => onChange(preset)}
						>
							{PRESETS[preset][0]}
						</Button>
						<Text id={`${id}-${preset}`} role="body" tone="secondary">
							{PRESETS[preset][1]}
						</Text>
					</div>
				))}
			</Surface>
		</section>
	);
}

export function ConsentSelectionSummary({
	selected,
	total,
}: {
	selected: readonly ConsentPermission[];
	total?: number;
}) {
	const counts = [
		["Read", selected.filter((item) => item.authority === "read").length],
		[
			"Write",
			selected.filter(
				(item) => item.authority === "write" || item.authority === "execute",
			).length,
		],
		["Admin", selected.filter((item) => item.admin).length],
	] as const;
	return (
		<div aria-live="polite" className="flex flex-wrap items-center gap-2">
			<Text role="body" weight="semibold">
				{total === undefined
					? `${selected.length} ${selected.length === 1 ? "permission" : "permissions"}`
					: `${selected.length} of ${total} selected`}
			</Text>
			{counts
				.filter(([, count]) => count > 0)
				.map(([label, count]) => (
					<Badge
						key={label}
						variant={label === "Admin" ? "error" : "secondary"}
					>
						{count} {label}
					</Badge>
				))}
		</div>
	);
}

export function ConsentOrganizationChips({
	organizations,
}: {
	organizations: readonly { id: string; name: string }[];
}) {
	if (!organizations.length) return null;
	return (
		<ul
			aria-label="Selected organizations"
			role="list"
			className="flex min-w-0 flex-wrap gap-1.5"
		>
			{organizations.map(({ id, name }) => (
				<li key={id} className="min-w-0 max-w-full">
					<Badge
						variant="secondary"
						className="max-w-full whitespace-normal wrap-anywhere"
					>
						{name}
					</Badge>
				</li>
			))}
		</ul>
	);
}

export function PlatformAdministrationWarning({
	checked,
	onChange,
	disabled,
}: {
	checked: boolean;
	onChange?: (checked: boolean) => void;
	disabled?: boolean;
}) {
	return (
		<Alert
			variant="warning"
			title={
				onChange ? "High-risk permission" : "Platform administration included"
			}
		>
			<div className="grid gap-2">
				<Text role="body">
					This grants administrator access across Tedix organizations. It can
					affect organizations outside this selection.
				</Text>
				{onChange ? (
					<Checkbox
						label="Platform administration"
						checked={checked}
						disabled={disabled}
						onCheckedChange={(value) => onChange(value === true)}
					/>
				) : null}
			</div>
		</Alert>
	);
}

export function ConsentReviewPermissions({
	permissions,
}: {
	permissions: readonly ConsentPermission[];
}) {
	const organizationPermissions = permissions.filter(
		({ name }) => name !== "platform:admin",
	);
	return (
		<>
			<ConsentSelectionSummary selected={organizationPermissions} />
			{permissions.length !== organizationPermissions.length ? (
				<PlatformAdministrationWarning checked />
			) : null}
			<ConsentPermissionGroups
				permissions={organizationPermissions}
				showTotal={false}
			/>
		</>
	);
}
