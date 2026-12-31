import { Info, UsersThree } from "@phosphor-icons/react";
import type {
	OsAffectedCollaborator,
	OsCollaboratorLink,
	OsCollaboratorRole,
	OsCollaboratorTarget,
} from "@tedix/api-contract/schemas/os-collaborators";
import { type ReactNode, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Avatar, AvatarFallback } from "@/components/kumo/avatar";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Input } from "@/components/kumo/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import {
	initials,
	personLabel,
	removalConsequences,
	ROLE_LABEL,
} from "./workspace-share-text";

/** A row that was just added stands out, then settles. */
export const ROW_CLASS =
	"-mx-2 rounded-md px-2 transition-[background-color] duration-700 motion-reduce:transition-none";

export type PendingRemoval = {
	target: OsCollaboratorTarget;
	label: string;
	/** A tedi is "it"; a person, or the people behind a link, are "they". */
	tedi?: boolean;
	affected: OsAffectedCollaborator[];
	keep: Set<string>;
};

/** A short "Learn more" beside a heading, instead of a paragraph under it. */
function LearnMore(props: { label: string; children: string }) {
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<Button variant="ghost" size="icon-xs" aria-label={props.label} />
				}
			>
				<Info size={14} />
			</TooltipTrigger>
			<TooltipContent>{props.children}</TooltipContent>
		</Tooltip>
	);
}

export function SectionHeading(props: {
	children: string;
	learnMore?: { label: string; text: string };
}) {
	return (
		<div className="flex min-h-6 items-center gap-1">
			<Text as="h3" role="label" tone="strong" className="m-0">
				{props.children}
			</Text>
			{props.learnMore ? (
				<LearnMore label={props.learnMore.label}>
					{props.learnMore.text}
				</LearnMore>
			) : null}
		</div>
	);
}

/**
 * A link's label and role, changed in place. The link keeps working and its
 * URL is never shown again.
 */
export function LinkSettingsForm(props: {
	link: OsCollaboratorLink;
	roleOptions: OsCollaboratorRole[];
	pending: boolean;
	error: string | null;
	onSave: (settings: { label: string; role: OsCollaboratorRole }) => void;
	onCancel: () => void;
}) {
	const [label, setLabel] = useState(props.link.label ?? "");
	const [role, setRole] = useState<OsCollaboratorRole>(props.link.role);
	const options = props.roleOptions.includes(props.link.role)
		? props.roleOptions
		: [...props.roleOptions, props.link.role];
	return (
		<Surface
			render={<form />}
			className="grid gap-2 p-3"
			data-link-settings
			onSubmit={(event) => {
				event.preventDefault();
				props.onSave({ label, role });
			}}
		>
			<div className="flex flex-col gap-2 sm:flex-row">
				<Input
					aria-label="Link name"
					placeholder="Link with sign-in"
					maxLength={120}
					value={label}
					onChange={(event) => setLabel(event.target.value)}
					className="min-w-0 flex-1"
				/>
				<RoleSelect
					ariaLabel="Role for people with this link"
					value={role}
					options={options}
					onChange={setRole}
				/>
			</div>
			<Text role="label" tone="secondary" className="m-0">
				The link stays the same. Everyone who joined through it moves to the new
				role.
			</Text>
			{props.error ? (
				<Text role="label" tone="error" className="m-0" aria-live="polite">
					{props.error}
				</Text>
			) : null}
			<div className="flex flex-wrap gap-2">
				<Button type="submit" size="sm" loading={props.pending}>
					Save
				</Button>
				<Button
					type="button"
					size="sm"
					variant="ghost"
					onClick={props.onCancel}
				>
					Cancel
				</Button>
			</div>
		</Surface>
	);
}

export function RoleSelect(props: {
	ariaLabel: string;
	value: OsCollaboratorRole;
	options: OsCollaboratorRole[];
	onChange: (role: OsCollaboratorRole) => void;
	disabled?: boolean;
}) {
	return (
		<Select
			value={props.value}
			onValueChange={(value) => props.onChange(value as OsCollaboratorRole)}
		>
			<SelectTrigger
				aria-label={props.ariaLabel}
				className="shrink-0"
				disabled={props.disabled}
			>
				<SelectValue>{ROLE_LABEL[props.value]}</SelectValue>
			</SelectTrigger>
			<SelectContent>
				{props.options.map((role) => (
					<SelectItem key={role} value={role}>
						{ROLE_LABEL[role]}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

export function PersonRow(props: {
	name: string;
	detail?: string;
	icon?: ReactNode;
	trailing: ReactNode;
	/** This row is the person looking at the dialog. */
	you?: boolean;
	/** Just added: stands out for a moment. */
	highlighted?: boolean;
	"data-collaborator"?: string;
}) {
	return (
		<li
			className={`flex min-h-11 items-center gap-3 ${ROW_CLASS}${props.highlighted ? " bg-kumo-tint" : ""}`}
			data-collaborator={props["data-collaborator"]}
			data-highlighted={props.highlighted || undefined}
		>
			<Avatar size="sm">
				<AvatarFallback>{props.icon ?? initials(props.name)}</AvatarFallback>
			</Avatar>
			<span className="grid min-w-0 flex-1">
				<Text as="span" role="body" className="truncate">
					{props.name}
					{props.you ? " (you)" : ""}
				</Text>
				{props.detail ? (
					<Text as="span" role="label" tone="secondary" className="truncate">
						{props.detail}
					</Text>
				) : null}
			</span>
			<span className="flex shrink-0 items-center gap-1">{props.trailing}</span>
		</li>
	);
}

/** An organization workspace is open to every member, at build level. */
export function EveryoneRow(props: { organization: string }) {
	return (
		<PersonRow
			name={`Everyone in ${props.organization}`}
			icon={<UsersThree size={12} />}
			trailing={
				<Text as="span" role="label" tone="secondary">
					{ROLE_LABEL.build}
				</Text>
			}
		/>
	);
}

export function RemovalConfirm(props: {
	pending: PendingRemoval;
	busy: boolean;
	error: string | null;
	onToggleKeep: (userId: string) => void;
	onCancel: () => void;
	onConfirm: () => void;
}) {
	const { pending } = props;
	const { removed, downgraded } = removalConsequences(
		pending.affected,
		pending.target,
	);
	const isLink = pending.target.kind === "link";
	return (
		<Alert variant="warning" data-removal-confirm>
			<AlertTitle>
				{isLink ? `Turn off ${pending.label}?` : `Remove ${pending.label}?`}
			</AlertTitle>
			<AlertDescription className="grid gap-3">
				<p className="m-0">
					{isLink
						? "The link stops working. People who joined only through it lose access."
						: pending.tedi
							? "It loses the access you gave it. You can invite it again later."
							: "They lose the access you gave them. You can invite them again later."}
				</p>
				{removed.length > 0 ? (
					<p className="m-0">
						This also removes{" "}
						{removed.map((person) => personLabel(person)).join(", ")}.
					</p>
				) : null}
				{downgraded.length > 0 ? (
					<p className="m-0">
						{downgraded
							.map(
								(person) =>
									`${personLabel(person)} drops to ${ROLE_LABEL[person.newRole ?? "use"].toLowerCase()}`,
							)
							.join("; ")}
						.
					</p>
				) : null}
				{removed.length + downgraded.length > 0 ? (
					<div className="grid gap-1">
						{[...removed, ...downgraded].map((person) => (
							<Checkbox
								key={person.userId}
								checked={pending.keep.has(person.userId)}
								onCheckedChange={() => props.onToggleKeep(person.userId)}
								label={`Keep ${personLabel(person)} at ${ROLE_LABEL[person.oldRole].toLowerCase()}`}
							/>
						))}
					</div>
				) : null}
				{props.error ? (
					<Text role="label" tone="error" className="m-0">
						{props.error}
					</Text>
				) : null}
				<div className="flex flex-wrap gap-2">
					<Button
						size="sm"
						variant="destructive"
						loading={props.busy}
						onClick={props.onConfirm}
					>
						{isLink ? "Turn off link" : "Remove"}
					</Button>
					<Button
						size="sm"
						variant="ghost"
						disabled={props.busy}
						onClick={props.onCancel}
					>
						Cancel
					</Button>
				</div>
			</AlertDescription>
		</Alert>
	);
}
