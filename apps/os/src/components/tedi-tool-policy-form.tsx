import {
	BROWSER_SESSION_KEEP_ALIVE_MAX_MS,
	BROWSER_SESSION_KEEP_ALIVE_MIN_MS,
	BrowserHostnamePatternSchema,
} from "@tedix/api-contract/schemas/tedi-browser-policy";
import {
	ToolPolicySchema,
	type ToolPolicy,
} from "@tedix/api-contract/schemas/tedi-config";
import { useEffect, useMemo, useState } from "react";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { SelectItem } from "@/components/kumo/select";
import { Switch } from "@/components/kumo/switch";
import { APPROVAL_LABEL } from "@/lib/tedi-wiring";

const SHELL_MODES = [
	"always-allow",
	"approve-first-then-allow",
	"always-approve",
] as const;
const TWO_WAY_MODES = ["always-allow", "always-approve"] as const;

function approvalLabel(mode: string) {
	const label = APPROVAL_LABEL[mode] ?? mode;
	return label.charAt(0).toUpperCase() + label.slice(1);
}

function listItems(text: string): string[] {
	return text
		.split(/[\n,]/)
		.map((item) => item.trim())
		.filter(Boolean);
}

function listText(items: readonly string[] | undefined): string {
	return (items ?? []).join("\n");
}

/** A one-per-line list whose every entry must pass `item`. */
function listField(item: z.ZodType<unknown>) {
	return z.string().superRefine((text, context) => {
		const items = listItems(text);
		if (items.length > 100) {
			context.addIssue({
				code: "custom",
				message: "Enter at most 100 entries.",
			});
			return;
		}
		for (const entry of items) {
			const parsed = item.safeParse(entry);
			if (!parsed.success) {
				context.addIssue({
					code: "custom",
					message: `“${entry}”: ${parsed.error.issues[0]?.message ?? "not allowed"}`,
				});
				return;
			}
		}
	});
}

const nameEntry = z.string().max(100, "Use 100 characters or fewer.");
const endpointEntry = z
	.string()
	.regex(
		/^[A-Za-z][A-Za-z0-9/]*$/,
		"Start with a letter; use only letters, digits and /.",
	);
const limitMode = z.enum(["any", "listed"]);

const toolPolicyFormSchema = z.object({
	bash: z.enum(SHELL_MODES),
	browser: z.enum(TWO_WAY_MODES),
	github: z.enum(TWO_WAY_MODES),
	deploy: z.enum(TWO_WAY_MODES),
	webSearch: z.enum(["inherit", "off"]),
	runtimeToolsMode: limitMode,
	runtimeTools: listField(nameEntry),
	mcpScopesMode: limitMode,
	mcpScopes: listField(nameEntry),
	mcpEndpointsMode: limitMode,
	mcpEndpoints: listField(endpointEntry),
	allowedHostnames: listField(BrowserHostnamePatternSchema),
	deniedHostnames: listField(BrowserHostnamePatternSchema),
	browserSessionMode: z.enum(["dynamic", "persistent"]),
	browserSessionName: z
		.string()
		.trim()
		.regex(
			/^[a-z0-9][a-z0-9-]{0,47}$/,
			"Use up to 48 lowercase letters, digits and hyphens, starting with a letter or digit.",
		),
	browserSessionKeepAliveSeconds: z.string().refine(
		(value) => {
			const ms = Number(value) * 1000;
			return (
				value.trim() !== "" &&
				Number.isFinite(ms) &&
				ms >= BROWSER_SESSION_KEEP_ALIVE_MIN_MS &&
				ms <= BROWSER_SESSION_KEEP_ALIVE_MAX_MS
			);
		},
		`Enter ${BROWSER_SESSION_KEEP_ALIVE_MIN_MS / 1000}–${BROWSER_SESSION_KEEP_ALIVE_MAX_MS / 1000} seconds.`,
	),
});
type ToolPolicyFormValues = z.input<typeof toolPolicyFormSchema>;

/** Form values for a stored tool policy; schema defaults fill unset modes. */
function toolPolicyFormValues(
	stored: ToolPolicy | null | undefined,
): ToolPolicyFormValues {
	const parsed = ToolPolicySchema.safeParse(stored ?? {});
	const policy = parsed.success ? parsed.data : ToolPolicySchema.parse({});
	const session = policy.browserSession;
	return {
		bash: policy.bash,
		browser: policy.browser,
		github: policy.github,
		deploy: policy.deploy,
		webSearch: policy.webSearch ?? "inherit",
		runtimeToolsMode: policy.runtimeTools ? "listed" : "any",
		runtimeTools: listText(policy.runtimeTools),
		mcpScopesMode: policy.mcpScopes ? "listed" : "any",
		mcpScopes: listText(policy.mcpScopes),
		mcpEndpointsMode: policy.mcpEndpoints ? "listed" : "any",
		mcpEndpoints: listText(policy.mcpEndpoints),
		allowedHostnames: listText(policy.browserEgress?.allowedHostnames),
		deniedHostnames: listText(policy.browserEgress?.deniedHostnames),
		browserSessionMode: session?.mode ?? "dynamic",
		browserSessionName:
			session?.mode === "persistent" ? session.name : "default",
		browserSessionKeepAliveSeconds: String(
			(session?.mode === "persistent"
				? session.keepAliveMs
				: BROWSER_SESSION_KEEP_ALIVE_MAX_MS) / 1000,
		),
	};
}

/**
 * The tool policy to save. Settings the form leaves untouched keep their
 * stored shape, so an unchanged browser egress block compares equal on the
 * server and needs no egress permission.
 */
function toolPolicyFromForm(
	values: ToolPolicyFormValues,
	stored: ToolPolicy | null | undefined,
): ToolPolicy {
	const base = stored ?? ({} as Partial<ToolPolicy>);
	const initial = toolPolicyFormValues(stored);
	const next: Record<string, unknown> = {
		...base,
		bash: values.bash,
		browser: values.browser,
		github: values.github,
		deploy: values.deploy,
	};
	const limit = (
		key: "runtimeTools" | "mcpScopes" | "mcpEndpoints",
		mode: string,
		text: string,
	) => {
		if (mode === "listed") next[key] = listItems(text);
		else delete next[key];
	};
	limit("runtimeTools", values.runtimeToolsMode, values.runtimeTools);
	limit("mcpScopes", values.mcpScopesMode, values.mcpScopes);
	limit("mcpEndpoints", values.mcpEndpointsMode, values.mcpEndpoints);

	if (values.webSearch === "off") next.webSearch = "off";
	else if (base.webSearch !== "inherit") delete next.webSearch;

	const egressChanged =
		values.allowedHostnames.trim() !== initial.allowedHostnames ||
		values.deniedHostnames.trim() !== initial.deniedHostnames;
	if (egressChanged) {
		const presets = base.browserEgress?.presets;
		next.browserEgress = {
			allowedHostnames: listItems(values.allowedHostnames),
			deniedHostnames: listItems(values.deniedHostnames),
			...(presets ? { presets } : {}),
		};
	}

	if (values.browserSessionMode === "persistent") {
		next.browserSession = {
			mode: "persistent",
			name: values.browserSessionName.trim(),
			keepAliveMs: Math.round(
				Number(values.browserSessionKeepAliveSeconds) * 1000,
			),
		};
	} else if (base.browserSession) {
		next.browserSession = { mode: "dynamic" };
	}
	return ToolPolicySchema.parse(next);
}

function toolPolicyIssues(error: z.ZodError): string {
	return error.issues
		.map((issue) =>
			issue.path.length
				? `${issue.path.join(".")}: ${issue.message}`
				: issue.message,
		)
		.join("; ");
}

const toolPolicyJsonSchema = z.object({
	json: z.string().transform((text, context): ToolPolicy => {
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			context.addIssue({
				code: "custom",
				message: "Tool policy must be valid JSON.",
			});
			return z.NEVER;
		}
		const parsed = ToolPolicySchema.safeParse(value);
		if (!parsed.success) {
			context.addIssue({
				code: "custom",
				message: `Tool policy is not valid: ${toolPolicyIssues(parsed.error)}`,
			});
			return z.NEVER;
		}
		return parsed.data;
	}),
});

function ModeSelect({
	form,
	name,
	label,
	description,
	options,
	disabled,
}: {
	form: Parameters<typeof FormField>[0]["form"];
	name: string;
	label: string;
	description?: string;
	options: ReadonlyArray<readonly [value: string, label: string]>;
	disabled: boolean;
}) {
	const items = options.map(([value, text]) => ({ value, label: text }));
	return (
		<FormField form={form} name={name} label={label} description={description}>
			{(field, meta) => (
				<FormSelect field={field} {...meta} disabled={disabled} items={items}>
					{options.map(([value, text]) => (
						<SelectItem key={value} value={value}>
							{text}
						</SelectItem>
					))}
				</FormSelect>
			)}
		</FormField>
	);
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
		label: "Connected-app scopes",
		any: "All scopes",
		listLabel: "Allowed scopes",
	},
	{
		mode: "mcpEndpointsMode",
		list: "mcpEndpoints",
		label: "Connected-app endpoints",
		any: "All endpoints",
		listLabel: "Allowed endpoints",
	},
] as const;

function ToolPolicyControlsForm({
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
			aria-label="Tool policy"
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
								? "One per line: a hostname, * or *.example.com."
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
				Save tool policy
			</Button>
		</SettingsForm>
	);
}

function ToolPolicyJsonForm({
	policy,
	disabled,
	onSave,
}: {
	policy: ToolPolicy | null | undefined;
	disabled: boolean;
	onSave: (policy: ToolPolicy) => void;
}) {
	const json = useMemo(() => JSON.stringify(policy ?? {}, null, 2), [policy]);
	const form = useZodForm({
		schema: toolPolicyJsonSchema,
		defaultValues: { json },
		validateOn: "blur",
		onSubmit: ({ value }) => onSave(value.json),
	});
	useEffect(() => form.reset({ json }), [form, json]);
	return (
		<SettingsForm
			aria-label="Tool policy JSON"
			onSubmit={(event) => {
				event.preventDefault();
				void form.handleSubmit();
			}}
		>
			<FormField form={form} name="json" label="Tool policy JSON">
				{(field, meta) => (
					<FormTextarea
						field={field}
						{...meta}
						rows={8}
						className="font-mono"
						disabled={disabled}
					/>
				)}
			</FormField>
			<Button type="submit" disabled={disabled}>
				Save tool policy
			</Button>
		</SettingsForm>
	);
}

/** What a tedi may do, edited with controls or, under Advanced, as JSON. */
export function ToolPolicySettingsForm({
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
	const [advanced, setAdvanced] = useState(false);
	return (
		<div className="grid min-w-0 gap-4">
			<Switch
				label="Advanced: edit as JSON"
				checked={advanced}
				onCheckedChange={setAdvanced}
			/>
			{advanced ? (
				<ToolPolicyJsonForm
					policy={policy}
					disabled={disabled}
					onSave={onSave}
				/>
			) : (
				<ToolPolicyControlsForm
					policy={policy}
					disabled={disabled}
					canManageEgress={canManageEgress}
					onSave={onSave}
				/>
			)}
		</div>
	);
}
