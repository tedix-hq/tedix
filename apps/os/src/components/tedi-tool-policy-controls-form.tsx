import {
	BROWSER_SESSION_KEEP_ALIVE_MAX_MS,
	BROWSER_SESSION_KEEP_ALIVE_MIN_MS,
} from "@tedix/api-contract/schemas/tedi-browser-policy";
import type { ToolPolicy } from "@tedix/api-contract/schemas/tedi-config";
import { useEffect, useMemo } from "react";
import { FormInput } from "@/components/forms/form-input";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { ModeSelect } from "@/components/tedi-tool-policy-mode-select";
import {
	SHELL_MODES,
	TWO_WAY_MODES,
	toolPolicyFormSchema,
	toolPolicyFormValues,
	toolPolicyFromForm,
} from "@/components/tedi-tool-policy-model";
import { APPROVAL_LABEL } from "@/lib/tedi-wiring";

function approvalLabel(mode: string) {
	const label = APPROVAL_LABEL[mode] ?? mode;
	return label.charAt(0).toUpperCase() + label.slice(1);
}

const approvalOptions = (modes: readonly string[]) =>
	modes.map((mode) => [mode, approvalLabel(mode)] as const);

const LIMITS = [
	{
		mode: "runtimeToolsMode",
		list: "runtimeTools",
		label: "Built-in tools",
		any: "All built-in tools",
		listLabel: "Allowed built-in tools",
	},
	{
		mode: "mcpScopesMode",
		list: "mcpScopes",
		label: "Connected app permissions",
		any: "All permissions",
		listLabel: "Allowed permissions",
	},
	{
		mode: "mcpEndpointsMode",
		list: "mcpEndpoints",
		label: "Connected app addresses",
		any: "All addresses",
		listLabel: "Allowed addresses",
	},
] as const;

export function ToolPolicyControlsForm({
	policy,
	disabled,
	canManageEgress,
	onSave,
}: {
	policy: ToolPolicy | null | undefined;
	disabled: boolean;
	canManageEgress: boolean;
	onSave: (policy: ToolPolicy) => void;
}) {
	const values = useMemo(() => toolPolicyFormValues(policy), [policy]);
	const form = useZodForm({
		schema: toolPolicyFormSchema,
		defaultValues: values,
		validateOn: "blur",
		onSubmit: ({ value }) => onSave(toolPolicyFromForm(value, policy)),
	});
	useEffect(() => form.reset(values), [form, values]);

	return (
		<SettingsForm
			aria-label="Tool rules"
			onSubmit={(event) => {
				event.preventDefault();
				void form.handleSubmit();
			}}
		>
			<div className="grid gap-4 sm:grid-cols-2">
				<ModeSelect
					form={form}
					name="bash"
					label="Shell commands"
					options={approvalOptions(SHELL_MODES)}
					disabled={disabled}
				/>
				<ModeSelect
					form={form}
					name="browser"
					label="Browser"
					options={approvalOptions(TWO_WAY_MODES)}
					disabled={disabled}
				/>
				<ModeSelect
					form={form}
					name="github"
					label="GitHub"
					options={approvalOptions(TWO_WAY_MODES)}
					disabled={disabled}
				/>
				<ModeSelect
					form={form}
					name="deploy"
					label="Deploys"
					options={approvalOptions(TWO_WAY_MODES)}
					disabled={disabled}
				/>
				<ModeSelect
					form={form}
					name="webSearch"
					label="Web search"
					description="Web search works only when the organization has it turned on."
					options={[
						["inherit", "Use the organization setting"],
						["off", "Off for this tedi"],
					]}
					disabled={disabled}
				/>
			</div>
			{LIMITS.map((limit) => (
				<div key={limit.mode} className="grid gap-4 sm:grid-cols-2">
					<ModeSelect
						form={form}
						name={limit.mode}
						label={limit.label}
						options={[
							["any", limit.any],
							["listed", "Only the ones listed"],
						]}
						disabled={disabled}
					/>
					<form.Subscribe selector={(state) => state.values[limit.mode]}>
						{(mode) =>
							mode === "listed" ? (
								<FormField
									form={form}
									name={limit.list}
									label={limit.listLabel}
									description="One per line. An empty list turns these off."
								>
									{(field, meta) => (
										<FormTextarea
											field={field}
											{...meta}
											rows={3}
											disabled={disabled}
										/>
									)}
								</FormField>
							) : null
						}
					</form.Subscribe>
				</div>
			))}
			<div className="grid gap-4 sm:grid-cols-2">
				{(
					[
						["allowedHostnames", "Allowed browser sites"],
						["deniedHostnames", "Blocked browser sites"],
					] as const
				).map(([name, label]) => (
					<FormField
						key={name}
						form={form}
						name={name}
						label={label}
						description={
							canManageEgress
								? "One per line: a site such as example.com, *.example.com, or * for all."
								: "Only organization admins can change browser sites."
						}
					>
						{(field, meta) => (
							<FormTextarea
								field={field}
								{...meta}
								rows={3}
								disabled={disabled || !canManageEgress}
							/>
						)}
					</FormField>
				))}
			</div>
			<div className="grid gap-4 sm:grid-cols-2">
				<ModeSelect
					form={form}
					name="browserSessionMode"
					label="Browser between turns"
					options={[
						["dynamic", "Keep it only when the tedi asks"],
						["persistent", "Keep one browser open"],
					]}
					disabled={disabled}
				/>
				<form.Subscribe selector={(state) => state.values.browserSessionMode}>
					{(mode) =>
						mode === "persistent" ? (
							<>
								<FormField
									form={form}
									name="browserSessionName"
									label="Browser name"
								>
									{(field, meta) => (
										<FormInput field={field} {...meta} disabled={disabled} />
									)}
								</FormField>
								<FormField
									form={form}
									name="browserSessionKeepAliveSeconds"
									label="Close after idle (seconds)"
								>
									{(field, meta) => (
										<FormInput
											field={field}
											{...meta}
											type="number"
											inputMode="numeric"
											min={BROWSER_SESSION_KEEP_ALIVE_MIN_MS / 1000}
											max={BROWSER_SESSION_KEEP_ALIVE_MAX_MS / 1000}
											disabled={disabled}
										/>
									)}
								</FormField>
							</>
						) : null
					}
				</form.Subscribe>
			</div>
			<Button type="submit" disabled={disabled}>
				Save tool rules
			</Button>
		</SettingsForm>
	);
}
