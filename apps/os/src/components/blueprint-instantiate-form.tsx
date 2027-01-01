import {
	CalendarResourcePicker,
	calendarResourceSelection,
} from "./calendar-resource-picker";
import type { OsWorkspaceResourceSelection } from "@tedix/api-contract/schemas/os-workspace-resources";
import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import {
	type OsBlueprintStarterSetup,
	OsBlueprintStarterSetupSchema,
} from "@tedix/api-contract/schemas/os-blueprint-starter-content";
import type { OsBlueprintResourceBinding } from "@tedix/api-contract/schemas/os-workspace-resources";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { useForm, useStore } from "@tanstack/react-form";
import { type ReactNode, useMemo, useState } from "react";
import { FormInput } from "@/components/forms/form-input";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button, buttonVariants } from "@/components/kumo/button";
import { errorMessage, isConflictError } from "@/lib/orpc-error";
import { Link } from "@/components/kumo/link";
import { Input } from "@/components/kumo/input";
import { KumoSelect } from "@/components/kumo/select";
import { activeMemberOptions } from "@/components/work-form-pickers";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { memberDirectoryQueryOptions } from "@/lib/query-options/admin";
import { workHref } from "@/lib/work-home-search";
import { FormField } from "@/components/kumo/forms/form-field";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osQuery } from "@/lib/os-query-options";
import { useOsFormattingPreferences, formatCount } from "@/lib/format";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { EditorLabel } from "./blueprint-definition-editor";
import {
	type BlueprintAdditions,
	BlueprintSetupCheck,
	BlueprintWillAdd,
} from "./blueprint-instantiate-preview";

export {
	type BlueprintAdditions,
	blueprintAdditionsFromDefinition,
} from "./blueprint-instantiate-preview";

interface InstantiateSuccess {
	workspaceHref: string;
	workspaceName: string;
	gadgetCount: number;
	singleAppId?: string;
	memberUserId?: string;
}

/** The instantiate result subset the form reports back; both blueprint verbs return it. */
interface InstantiateResult {
	workspace: { id: string; name: string };
	gadgets: { gadget: { id: string } }[];
}

export function TemplateWorkspaceCreation({
	children,
	appAlternative,
}: {
	children: ReactNode;
	appAlternative?: ReactNode;
}) {
	const context = useOsOperationalContext();
	if (context.isPending) {
		return (
			<Text role="body" tone="secondary" aria-live="polite">
				Checking who can create a workspace…
			</Text>
		);
	}
	if (context.isError) {
		return (
			<LoadError
				title="Workspace creation permissions could not be checked."
				error={context.error}
				onRetry={context.refetch}
				retrying={context.isFetching}
			/>
		);
	}
	const { permissions } = context.data.authority;
	if (permissions.includes("os:publish")) return children;

	return (
		<div className="grid gap-2">
			<Text role="body">
				Your role can’t create a workspace from this template. Ask an
				organization admin to create it for you.
			</Text>
			{permissions.includes("os:author") && appAlternative}
		</div>
	);
}

export function TemplateAppAlternative({ name }: { name: string }) {
	return (
		<div className="grid gap-1">
			<Text role="body">
				In a workspace where you can add apps, open Files, choose{" "}
				<strong>+ New → App</strong> and select {name}.
			</Text>
			<Link href="/workspaces" className="w-fit">
				Browse workspaces
			</Link>
		</div>
	);
}

type TeammatePickerProps = {
	value: string;
	onChange: (memberUserId: string) => void;
};

/** Only an owner or admin may hand someone accepted tasks. */
function NewTeammatePicker(props: TeammatePickerProps) {
	const { authority, organization } = useOsOperationalContext().data ?? {};
	if (authority?.role !== "owner" && authority?.role !== "admin") return null;
	return <TeammateSelect organizationId={organization?.id ?? ""} {...props} />;
}

function TeammateSelect({
	organizationId,
	value,
	onChange,
}: TeammatePickerProps & { organizationId: string }) {
	const members = useInfiniteQuery(
		memberDirectoryQueryOptions(organizationId, "active"),
	);
	useLoadRemainingPages(members);
	if (members.isError)
		return (
			<LoadError
				title="Teammates could not be loaded"
				error={members.error}
				onRetry={() => void members.refetch()}
				retrying={members.isFetching}
			/>
		);
	const people = activeMemberOptions(
		members.data?.pages.flatMap((page) =>
			page.data.filter((member) => !member.kind || member.kind === "human"),
		) ?? [],
	);
	return (
		<KumoSelect
			label="New teammate"
			value={value}
			items={{
				"": "No one yet (tasks stay unassigned)",
				...Object.fromEntries(people.map(({ value, label }) => [value, label])),
			}}
			onValueChange={(next) => onChange(next ? String(next) : "")}
		/>
	);
}

/**
 * Workspace-name input plus instantiate button, shared by the own-blueprint
 * detail panel (`blueprints.instantiate`) and the Explore gallery cards
 * (`blueprints.instantiateFromGallery`) — only the request differs.
 */
export function InstantiateForm({
	request,
	blueprintId,
	revisionId,
	resourceRequirements = [],
	nameFieldLabel = "Workspace name",
	successNote,
	additions,
	starterRevisionId,
	inputs,
	inputsReady = true,
	describeFailure,
}: {
	request: (
		workspaceName: string,
		resourceBindings: OsBlueprintResourceBinding[],
		starterSetup?: OsBlueprintStarterSetup,
	) => Promise<InstantiateResult>;
	blueprintId?: string;
	revisionId?: string;
	resourceRequirements?: NonNullable<
		OsBlueprintDefinition["requirements"]
	>["resources"];
	nameFieldLabel?: string;
	successNote?: string;
	additions?: BlueprintAdditions;
	starterRevisionId?: string;
	inputs?: ReactNode;
	inputsReady?: boolean;
	describeFailure?: (error: unknown) => string;
}) {
	useOsFormattingPreferences();
	const [success, setSuccess] = useState<InstantiateSuccess | null>(null);
	const [startDate, setStartDate] = useState("");
	const [buddy, setBuddy] = useState("");
	const [memberUserId, setMemberUserId] = useState("");
	const starterSetup = OsBlueprintStarterSetupSchema.safeParse({
		revisionId: starterRevisionId,
		startDate,
		buddy,
		...(memberUserId && { memberUserId }),
	});
	const [calendarSelections, setCalendarSelections] = useState<
		Record<
			string,
			OsWorkspaceResourceSelection & { connectionInstanceId: string }
		>
	>({});
	const defaultValues = useMemo(
		() => ({
			workspaceName: "",
			resourceSelections: {} as Record<
				string,
				{ providerResourceId: string; name: string }
			>,
		}),
		[],
	);
	const form = useForm({
		defaultValues,
		onSubmit: ({ value }) => instantiate.mutate(value),
	});
	const { workspaceName, resourceSelections } = useStore(
		form.store,
		(state) => state.values,
	);
	const bindings = (resourceRequirements ?? []).map((requirement) => ({
		slot: requirement.slot,
		selection: calendarSelections[requirement.slot] ?? {
			providerId: requirement.providerId,
			connectionScope:
				requirement.tokenScope === "user"
					? ("user" as const)
					: ("tenant" as const),
			requiredScopes: requirement.scopes,
			resourceType: requirement.resourceType,
			providerResourceId:
				resourceSelections[requirement.slot]?.providerResourceId.trim() ?? "",
			name: resourceSelections[requirement.slot]?.name.trim() ?? "",
			metadata: {},
		},
	}));
	const resourcesComplete = bindings.every(
		(binding) =>
			binding.selection.providerResourceId.length > 0 &&
			binding.selection.name.length > 0,
	);
	const preflight = useQuery({
		...osQuery.osWorkspaces.blueprints.preflight.queryOptions({
			input: {
				blueprintId: blueprintId ?? "",
				resourceBindings: bindings.filter(
					(binding) =>
						binding.selection.providerResourceId.length > 0 &&
						binding.selection.name.length > 0,
				),
			},
		}),
		enabled: Boolean(blueprintId),
		retry: false,
	});
	const currentPreflight =
		preflight.data?.preflight &&
		preflight.data.preflight.revisionId === revisionId
			? preflight.data.preflight
			: null;
	const preflightBlocksInstantiation =
		Boolean(blueprintId) &&
		(preflight.isPending ||
			(preflight.isSuccess && currentPreflight === null) ||
			(currentPreflight !== null && !currentPreflight.instantiateAllowed));

	const instantiate = useMutation({
		mutationFn: (value: {
			workspaceName: string;
			resourceSelections: Record<
				string,
				{ providerResourceId: string; name: string }
			>;
		}) => {
			const submittedBindings = (resourceRequirements ?? []).map(
				(requirement) => ({
					slot: requirement.slot,
					selection: calendarSelections[requirement.slot] ?? {
						providerId: requirement.providerId,
						connectionScope:
							requirement.tokenScope === "user"
								? ("user" as const)
								: ("tenant" as const),
						requiredScopes: requirement.scopes,
						resourceType: requirement.resourceType,
						providerResourceId:
							value.resourceSelections[
								requirement.slot
							]?.providerResourceId.trim() ?? "",
						name: value.resourceSelections[requirement.slot]?.name.trim() ?? "",
						metadata: {},
					},
				}),
			);
			return request(
				value.workspaceName.trim(),
				submittedBindings,
				starterSetup.data,
			);
		},
		onSuccess: (result) => {
			setSuccess({
				workspaceHref: `/workspace/${encodeURIComponent(result.workspace.id)}`,
				workspaceName: result.workspace.name,
				gadgetCount: result.gadgets.length,
				singleAppId:
					result.gadgets.length === 1
						? result.gadgets[0]?.gadget.id
						: undefined,
				memberUserId: memberUserId || undefined,
			});
			form.reset();
			setCalendarSelections({});
			setStartDate("");
			setBuddy("");
			setMemberUserId("");
		},
	});
	const canSubmit =
		Boolean(workspaceName.trim()) &&
		resourcesComplete &&
		!preflightBlocksInstantiation &&
		inputsReady &&
		(!starterRevisionId || starterSetup.success) &&
		!instantiate.isPending;
	return (
		<form
			className="grid gap-3"
			onSubmit={(event) => {
				event.preventDefault();
				event.stopPropagation();
				if (canSubmit) void form.handleSubmit();
			}}
		>
			{additions && <BlueprintWillAdd additions={additions} />}
			{starterRevisionId && (
				<fieldset
					className="grid min-w-0 gap-2"
					disabled={instantiate.isPending}
				>
					<legend>Onboarding setup</legend>
					<Text role="label" tone="secondary">
						The new workspace records the start date and buddy in an onboarding
						document. Task dates count from the start date. This doesn’t give
						anyone access: each task says whom to ask.
					</Text>
					<NewTeammatePicker value={memberUserId} onChange={setMemberUserId} />
					<label className="grid min-w-0 gap-1">
						Start date
						<Input
							type="date"
							aria-label="Start date"
							className="min-w-0"
							required
							value={startDate}
							onChange={(event) => setStartDate(event.target.value)}
						/>
					</label>
					<label className="grid min-w-0 gap-1">
						Buddy
						<Input
							aria-label="Buddy"
							required
							value={buddy}
							maxLength={120}
							onChange={(event) => setBuddy(event.target.value)}
						/>
					</label>
				</fieldset>
			)}
			{inputs && (
				<fieldset
					className="grid min-w-0 gap-2"
					disabled={instantiate.isPending}
				>
					{inputs}
				</fieldset>
			)}
			{blueprintId && (
				<div className="grid gap-2" aria-live="polite">
					<EditorLabel>Setup check</EditorLabel>
					{preflight.isPending && (
						<Text role="label" tone="secondary" className="m-0">
							Checking this template against your organization…
						</Text>
					)}
					{preflight.isError && (
						<LoadError
							title="Setup check unavailable"
							error={preflight.error}
							onRetry={() => void preflight.refetch()}
							retrying={preflight.isFetching}
						/>
					)}
					{preflight.isSuccess &&
						preflight.data?.preflight &&
						!currentPreflight && (
							<Text role="label" tone="error" className="m-0">
								This template has changed. Reload it before creating a
								workspace.
							</Text>
						)}
					{currentPreflight && (
						<BlueprintSetupCheck preflight={currentPreflight} />
					)}
				</div>
			)}
			{(resourceRequirements ?? []).map((requirement) => (
				<Surface key={requirement.slot} className="grid gap-2 p-3">
					<div className="flex flex-wrap items-center gap-2">
						<EditorLabel>{requirement.label}</EditorLabel>
						<Badge variant="outline">
							{requirement.providerId} · {requirement.resourceType}
						</Badge>
					</div>
					{calendarSelections[requirement.slot] && (
						<Text as="p">
							Selected: {calendarSelections[requirement.slot]!.name}
						</Text>
					)}
					{requirement.resourceType === "calendar" ? (
						<CalendarResourcePicker
							providerId={requirement.providerId}
							tokenScope={requirement.tokenScope}
							onSelect={(choice) =>
								setCalendarSelections((current) => ({
									...current,
									[requirement.slot]: {
										...calendarResourceSelection(choice),
										requiredScopes: requirement.scopes,
									},
								}))
							}
						/>
					) : (
						<>
							{(["providerResourceId", "name"] as const).map((key) => (
								<FormField
									key={key}
									form={form}
									name={`resourceSelections.${requirement.slot}.${key}`}
									label={
										key === "providerResourceId"
											? "Provider resource ID"
											: "Display name"
									}
								>
									{(field, meta) => (
										<FormInput
											field={field}
											{...meta}
											aria-label={`${requirement.label} ${key === "providerResourceId" ? "provider resource ID" : "display name"}`}
										/>
									)}
								</FormField>
							))}
						</>
					)}
				</Surface>
			))}
			<div className="flex flex-wrap items-center gap-2">
				<FormField form={form} name="workspaceName" label={nameFieldLabel}>
					{(field, meta) => (
						<FormInput field={field} {...meta} aria-label={nameFieldLabel} />
					)}
				</FormField>
				<Button size="sm" disabled={!canSubmit} type="submit">
					{instantiate.isPending ? "Creating…" : "Create workspace"}
				</Button>
			</div>
			{instantiate.isError &&
				(isConflictError(instantiate.error) ? (
					<Text role="label" tone="error" className="m-0">
						That workspace name is already taken — pick another.
					</Text>
				) : (
					<Alert variant="destructive">
						<AlertTitle>Couldn't create workspace</AlertTitle>
						<AlertDescription>
							{describeFailure?.(instantiate.error) ??
								errorMessage(
									instantiate.error,
									"Could not create a workspace from this template.",
								)}
						</AlertDescription>
					</Alert>
				))}
			{success && (
				<div className="grid gap-1">
					<Text role="label" tone="secondary" className="m-0">
						Created workspace{" "}
						<strong className="text-kumo-strong">
							{success.workspaceName}
						</strong>{" "}
						with {formatCount(success.gadgetCount)}{" "}
						{success.gadgetCount === 1 ? "app" : "apps"}.
						{successNote ? ` ${successNote}` : ""}
					</Text>
					<div className="flex flex-wrap items-center gap-2">
						{success.singleAppId && (
							<Link
								href={`${success.workspaceHref}?${new URLSearchParams({
									workpiece: `gadget:${success.singleAppId}`,
									pane: "workpiece",
								})}`}
								variant="plain"
								className={buttonVariants({ size: "sm" })}
							>
								Open app
							</Link>
						)}
						<Link href={success.workspaceHref}>Open workspace</Link>
						{success.memberUserId && (
							<Link
								href={workHref({ tab: "planned", owner: success.memberUserId })}
							>
								See their open tasks
							</Link>
						)}
					</div>
				</div>
			)}
		</form>
	);
}
