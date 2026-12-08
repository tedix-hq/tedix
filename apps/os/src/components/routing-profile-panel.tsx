import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	RoutingProfilePatchSchema,
	RoutingPrioritySchema,
	RoutingRiskSchema,
	type RoutingProfileState,
	type RoutingProfilePatch,
	type RoutingProfileScope,
	type RoutingProfileTarget,
	type SetRoutingProfileInput,
} from "@tedix/api-contract/schemas/routing-profile";
import {
	RoutingImportanceSchema,
	RoutingModeSchema,
} from "@tedix/api-contract/schemas/routing-mode";
import { ROUTING_MODE_LABELS } from "@tedix/api-contract/utils/routing-mode";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { Input } from "@/components/kumo/input";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";

const SCOPES = [
	{ value: "organization", label: "Organization" },
	{ value: "project", label: "Project" },
	{ value: "owner", label: "Work owner" },
] as const;
const MODES = RoutingModeSchema.options;
const IMPORTANCE = RoutingImportanceSchema.options;
const PRIORITIES = RoutingPrioritySchema.options;
const RISKS = RoutingRiskSchema.options;
const title = (value: string) => value[0]?.toUpperCase() + value.slice(1);
const inputs = <Key extends string, Value>(
	keys: readonly Key[],
	read: (key: Key) => Value | undefined,
) =>
	Object.fromEntries(
		keys.flatMap((key) => {
			const value = read(key);
			return value === undefined ? [] : [[key, value]];
		}),
	);

export function RoutingProfilePanel() {
	const [scope, setScope] = useState<RoutingProfileScope>("organization");
	const [scopeId, setScopeId] = useState("");
	const [selectedId, selectId] = useState("");
	const target: RoutingProfileTarget =
		scope === "organization" ? { scope } : { scope, scopeId: selectedId };
	return (
		<SettingsSection aria-label="Routing profile">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Routing profile</SectionTitle>
					<SectionDescription>
						Clef uses these values to weigh success, spending and interruptions.
						Work owner overrides take precedence over project and organization
						values.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-4">
				<SettingsForm
					className="flex flex-wrap items-end gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						selectId(scopeId.trim());
					}}
				>
					<div className="min-w-40">
						<KumoSelect<RoutingProfileScope>
							label="Profile scope"
							value={scope}
							items={[...SCOPES]}
							onValueChange={(next) => {
								if (!next) return;
								setScope(next);
								setScopeId("");
								selectId("");
							}}
						/>
					</div>
					{scope !== "organization" && (
						<>
							<div className="min-w-56">
								<Input
									label={
										scope === "project" ? "Project ID" : "Work owner's user ID"
									}
									value={scopeId}
									onChange={(event) => setScopeId(event.target.value)}
									maxLength={128}
									required
								/>
							</div>
							<Button
								type="submit"
								variant="outline"
								disabled={!scopeId.trim()}
							>
								Open profile
							</Button>
						</>
					)}
				</SettingsForm>
				{(scope === "organization" || selectedId) && (
					<ProfileEditor key={JSON.stringify(target)} target={target} />
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}

function ProfileEditor({ target }: { target: RoutingProfileTarget }) {
	const cache = useQueryClient();
	const options = osQuery.routingMode.getProfile.queryOptions({
		input: target,
	});
	const state = useQuery(options);
	const save = useMutation({
		mutationFn: (input: SetRoutingProfileInput) =>
			osApi.routingMode.setProfile(input),
		onSuccess: (data) => cache.setQueryData(options.queryKey, data),
	});
	if (state.isPending)
		return <LoadingArea className="h-28" label="Loading routing profile" />;
	if (state.isError)
		return (
			<Alert variant="destructive">
				<AlertTitle>Routing profile could not be loaded</AlertTitle>
				<AlertDescription>
					{state.error.message}{" "}
					<Button variant="outline" onClick={() => void state.refetch()}>
						Retry
					</Button>
				</AlertDescription>
			</Alert>
		);
	const { data } = state;
	return (
		<>
			{save.error && (
				<Alert variant="destructive">
					<AlertTitle>Routing profile could not be saved</AlertTitle>
					<AlertDescription>{save.error.message}</AlertDescription>
				</Alert>
			)}
			<ProfileFields
				key={JSON.stringify(data.patch)}
				data={data}
				busy={save.isPending}
				onSave={(patch) => save.mutate({ ...target, patch })}
			/>
			{data.feedback.length > 0 && (
				<div className="grid gap-2">
					<Text role="label" weight="medium">
						Recent owner feedback
					</Text>
					<Text role="caption" tone="secondary">
						Each reversal adds one percentage point to success minimums and 5%
						to success values, up to 10 points and 50% per scope. Saving or
						resetting the profile starts learning again for that scope.
					</Text>
					<ul className="grid gap-2">
						{data.feedback.map((row) => (
							<li key={row.id}>
								<Text as="p">{row.reason}</Text>
								<Text as="p" role="caption" tone="secondary">
									{absoluteTime(row.createdAt)} ·{" "}
									<a
										className="underline"
										href={`/work/items/${encodeURIComponent(row.workItemId)}`}
									>
										Open Work
									</a>
								</Text>
							</li>
						))}
					</ul>
				</div>
			)}
		</>
	);
}

function ProfileFields({
	data,
	busy,
	onSave,
}: {
	data: RoutingProfileState;
	busy: boolean;
	onSave: (patch: RoutingProfilePatch | null) => void;
}) {
	const { patch, inherited, effective, canEdit } = data;
	const [error, setError] = useState<string>();
	return (
		<SettingsForm
			className="grid gap-4"
			onSubmit={(event) => {
				event.preventDefault();
				const values = new FormData(event.currentTarget);
				const value = (key: string) => {
					const raw = String(values.get(key) ?? "").trim();
					return raw && raw !== "inherit" ? raw : undefined;
				};
				const number = (key: string, scale = 1) => {
					const raw = value(key);
					return raw === undefined ? undefined : Number(raw) / scale;
				};
				const parsed = RoutingProfilePatchSchema.safeParse({
					successBars: inputs(MODES, (mode) =>
						inputs(IMPORTANCE, (level) => number(`${mode}.${level}`, 100)),
					),
					successValuesUsd: inputs(IMPORTANCE, (level) =>
						number(`value.${level}`),
					),
					modeFactors: inputs(MODES, (mode) => number(`factor.${mode}`)),
					priorityImportance: inputs(PRIORITIES, (priority) =>
						value(`priority.${priority}`),
					),
					riskImportance: inputs(RISKS, (risk) => value(`risk.${risk}`)),
					ownerQuestionUsd: number("question"),
				});
				if (!parsed.success) {
					setError(
						"Check that percentages, dollar amounts and multipliers are in range.",
					);
					return;
				}
				setError(undefined);
				onSave(parsed.data);
			}}
		>
			{canEdit && (
				<Text role="caption" tone="secondary">
					Leave a field empty to inherit its value. This editor shows the
					organization as the base for a Work owner. On a task with a project
					profile, its values also apply where the owner leaves fields empty.
				</Text>
			)}
			<ProfileFieldsGroup label="Minimum success rate (%)">
				{MODES.flatMap((mode) =>
					IMPORTANCE.map((level) => (
						<NumberField
							key={`${mode}.${level}`}
							name={`${mode}.${level}`}
							label={`${ROUTING_MODE_LABELS[mode]} · ${title(level)}`}
							value={patch?.successBars?.[mode]?.[level]}
							inherited={inherited.successBars[mode][level]}
							effective={effective.successBars[mode][level]}
							scale={100}
							max={100}
							canEdit={canEdit}
						/>
					)),
				)}
			</ProfileFieldsGroup>
			<Text role="caption" tone="secondary">
				Economy also honors the organization’s Economy minimum.
			</Text>
			<ProfileFieldsGroup label="Value of one success (USD)">
				{IMPORTANCE.map((level) => (
					<NumberField
						key={level}
						name={`value.${level}`}
						label={title(level)}
						value={patch?.successValuesUsd?.[level]}
						inherited={inherited.successValuesUsd[level]}
						effective={effective.successValuesUsd[level]}
						max={100_000}
						canEdit={canEdit}
					/>
				))}
			</ProfileFieldsGroup>
			<ProfileFieldsGroup label="Success value multiplier">
				{MODES.map((mode) => (
					<NumberField
						key={mode}
						name={`factor.${mode}`}
						label={ROUTING_MODE_LABELS[mode]}
						value={patch?.modeFactors?.[mode]}
						inherited={inherited.modeFactors[mode]}
						effective={effective.modeFactors[mode]}
						max={100}
						canEdit={canEdit}
					/>
				))}
			</ProfileFieldsGroup>
			<ProfileFieldsGroup label="Importance by priority">
				{PRIORITIES.map((priority) => (
					<ImportanceField
						key={priority}
						name={`priority.${priority}`}
						label={title(priority)}
						value={patch?.priorityImportance?.[priority]}
						inherited={inherited.priorityImportance[priority]}
						canEdit={canEdit}
					/>
				))}
			</ProfileFieldsGroup>
			<ProfileFieldsGroup label="Importance by risk">
				{RISKS.map((risk) => (
					<ImportanceField
						key={risk}
						name={`risk.${risk}`}
						label={title(risk)}
						value={patch?.riskImportance?.[risk]}
						inherited={inherited.riskImportance[risk]}
						canEdit={canEdit}
					/>
				))}
			</ProfileFieldsGroup>
			<div className="max-w-64">
				<NumberField
					name="question"
					label="Cost of one owner question (USD)"
					value={patch?.ownerQuestionUsd}
					inherited={inherited.ownerQuestionUsd}
					effective={effective.ownerQuestionUsd}
					max={100_000}
					canEdit={canEdit}
				/>
			</div>
			{error && (
				<Text as="p" role="caption">
					{error}
				</Text>
			)}
			{canEdit && (
				<div className="flex flex-wrap gap-2">
					<Button type="submit" disabled={busy}>
						Save profile
					</Button>
					<Button
						type="button"
						variant="outline"
						disabled={busy || (!patch && !data.feedback.length)}
						onClick={() => onSave(null)}
					>
						Reset profile
					</Button>
				</div>
			)}
		</SettingsForm>
	);
}

function ProfileFieldsGroup({
	label,
	children,
}: {
	label: string;
	children: React.ReactNode;
}) {
	return (
		<fieldset className="grid gap-2">
			<legend className="mb-2">
				<Text role="label" weight="medium">
					{label}
				</Text>
			</legend>
			<div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{children}</div>
		</fieldset>
	);
}

function NumberField({
	name,
	label,
	value,
	inherited,
	effective,
	max,
	scale = 1,
	canEdit,
}: {
	name: string;
	label: string;
	value?: number;
	inherited: number;
	effective: number;
	max: number;
	scale?: number;
	canEdit: boolean;
}) {
	const display = (number: number) =>
		Math.round(number * scale * 10_000) / 10_000;
	return (
		<label className="grid gap-1">
			<Text role="label">{label}</Text>
			{canEdit ? (
				<>
					<Input
						name={name}
						aria-label={label}
						type="number"
						min={0}
						max={max}
						step="any"
						defaultValue={value === undefined ? "" : display(value)}
						placeholder={String(display(inherited))}
					/>
					{display(effective) !== display(value ?? inherited) && (
						<Text role="caption" tone="secondary">
							With learning: {display(effective)}
						</Text>
					)}
				</>
			) : (
				<Text>{display(effective)}</Text>
			)}
		</label>
	);
}

type Importance = (typeof IMPORTANCE)[number];
function ImportanceField({
	name,
	label,
	value,
	inherited,
	canEdit,
}: {
	name: string;
	label: string;
	value?: Importance;
	inherited: Importance;
	canEdit: boolean;
}) {
	return canEdit ? (
		<KumoSelect<Importance | "inherit">
			label={label}
			name={name}
			defaultValue={value ?? "inherit"}
			items={[
				{ value: "inherit", label: `Inherit (${title(inherited)})` },
				...IMPORTANCE.map((level) => ({ value: level, label: title(level) })),
			]}
		/>
	) : (
		<div>
			<Text role="label">{label}</Text>
			<Text as="p">{title(value ?? inherited)}</Text>
		</div>
	);
}
