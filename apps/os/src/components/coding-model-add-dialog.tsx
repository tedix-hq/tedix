import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import { addCustomModel } from "@tedix/api-contract/utils/runner-providers";
import { addProvider } from "@/lib/runner-policy-provider-edits";
import { ProviderGatewayDialog } from "@/components/provider-gateway-dialog";
import type { GatewaySettings } from "./provider-gateway-types";
import { ProviderOpenCodeImportDialog } from "@/components/provider-opencode-import-dialog";
import { AddProviderDialog } from "./coding-models-setup";
import { errorText } from "./coding-models-shared";
import type { CodingModels } from "./use-coding-models";
import type { RunnerProviderApiKey } from "@tedix/api-contract/schemas/runner-policy";
import {
	type ApiKeyVendor,
	awsRegionError,
	azureEndpointError,
} from "@tedix/api-contract/schemas/runner-providers";
import { type ReactNode, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { accountIdError, accountIdFromPaste } from "@/lib/cloudflare-ids";
import { API_KEY_VENDOR_LABELS } from "@/lib/runner-policy-provider-edits";

/** Key settings without the secret name, which Tedix picks for the provider instance. */
export type ProviderKeySettings = Omit<RunnerProviderApiKey, "secretRef">;

export type ProviderKeyTest = {
	ok: boolean;
	status?: string;
	model: string | null;
	error?: string;
	/** The saved provider, when the key was saved. */
	id?: string;
};

type Field = {
	key:
		| "region"
		| "endpoint"
		| "deployment"
		| "baseModel"
		| "accountId"
		| "id"
		| "secret";
	label: string;
	placeholder?: string;
	optional?: boolean;
	secret?: boolean;
	check?: (value: string) => string | null;
	fromPaste?: (text: string) => string;
};

/** What each vendor asks for. `id` and `secret` become the stored key. */
const VENDOR_FIELDS: Record<ApiKeyVendor, Field[]> = {
	"aws-bedrock": [
		{ key: "id", label: "Access key ID", placeholder: "AKIA…" },
		{ key: "secret", label: "Secret access key", secret: true },
		{
			key: "region",
			label: "Region",
			placeholder: "us-east-1",
			optional: true,
			check: awsRegionError,
		},
	],
	anthropic: [
		{ key: "secret", label: "API key", placeholder: "sk-ant-…", secret: true },
	],
	openai: [
		{ key: "secret", label: "API key", placeholder: "sk-…", secret: true },
	],
	"azure-openai": [
		{
			key: "endpoint",
			label: "Endpoint",
			placeholder: "https://example.openai.azure.com",
			check: azureEndpointError,
		},
		{ key: "deployment", label: "Deployment", placeholder: "gpt-4o-mini" },
		{
			key: "baseModel",
			label: "Base model ID (optional)",
			placeholder: "Enter if different from the deployment name",
			optional: true,
		},
		{ key: "secret", label: "API key", secret: true },
	],
	"workers-ai": [
		{
			key: "accountId",
			label: "Account ID",
			check: accountIdError,
			fromPaste: accountIdFromPaste,
		},
		{ key: "secret", label: "API token", secret: true },
	],
	google: [
		{ key: "secret", label: "API key", placeholder: "AIza…", secret: true },
	],
};

/** Where each provider lets people create a key. */
const KEY_PAGES: Partial<Record<ApiKeyVendor, string>> = {
	openai: "https://platform.openai.com/api-keys",
	anthropic: "https://platform.claude.com/settings/keys",
	google: "https://aistudio.google.com/apikey",
	"workers-ai": "https://dash.cloudflare.com/profile/api-tokens",
};

/** Where each provider lets people add credit; a new key has none. */
const CREDIT_PAGES: Partial<Record<ApiKeyVendor, string>> = {
	openai: "https://platform.openai.com/settings/organization/billing",
	anthropic: "https://platform.claude.com/spending/billing",
	google: "https://aistudio.google.com/billing",
};

/** What each provider is for and what a person needs there, to choose between them. */
const VENDOR_HELP: Record<ApiKeyVendor, string> = {
	openai:
		"For GPT models. It needs credit on your OpenAI API account. A ChatGPT plan does not count.",
	anthropic:
		"For Claude models. It needs credit on your Claude Console account. A Claude plan does not count.",
	google:
		"For Gemini models. You can start without paying, with low limits. Google may use what you send on its free tier to improve its products.",
	"azure-openai":
		"For organizations that already run a model in Azure. In the Azure portal, open that resource, then Keys and Endpoint.",
	"aws-bedrock":
		"For organizations that already use AWS. Create an access key for a user who may use Bedrock, in the AWS console under IAM.",
	"workers-ai":
		"For open models on your own Cloudflare account. Chat uses this key for @cf/ models.",
};

/** The vendors that need only a key come first. */
const VENDORS: ApiKeyVendor[] = [
	"openai",
	"anthropic",
	"google",
	"azure-openai",
	"aws-bedrock",
	"workers-ai",
];

function KeyPageLink({
	href,
	children,
}: {
	href: string;
	children: ReactNode;
}) {
	return (
		<a
			href={href}
			target="_blank"
			rel="noreferrer"
			className="text-kumo-link underline"
		>
			{children}
		</a>
	);
}

/** On a phone the outcome would open below the visible part of the form. */
const showOutcome = (outcome: HTMLElement | null) =>
	outcome?.scrollIntoView({ block: "center" });

/**
 * Add or replace the organization's own key for a model vendor. Saving stores
 * the key as an encrypted organization secret and runs one short live call with
 * it. Only a key that passes is kept; it is never shown again, only its hint.
 */
export function ProviderKeyDialog({
	open,
	onOpenChange,
	replacing,
	initialName,
	onSave,
	onShowModels,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The key being replaced; its vendor and settings stay. */
	replacing?: ProviderKeySettings;
	initialName?: string;
	onSave: (input: {
		name: string;
		settings: ProviderKeySettings;
		secret: string;
		model?: string;
	}) => Promise<ProviderKeyTest>;
	/** Opens the saved provider's models. */
	onShowModels?: (id: string) => void;
}) {
	const [vendor, setVendor] = useState<ApiKeyVendor>(
		replacing?.vendor ?? "openai",
	);
	const [name, setName] = useState(initialName ?? "");
	const [testModel, setTestModel] = useState("");
	const [values, setValues] = useState<Record<string, string>>({});
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<ProviderKeyTest | null>(null);
	const [error, setError] = useState<string | null>(null);
	const activeVendor = replacing?.vendor ?? vendor;
	const fields = VENDOR_FIELDS[activeVendor];
	const defaultName = `${API_KEY_VENDOR_LABELS[activeVendor]} (your key)`;
	const value = (key: Field["key"]) =>
		(
			values[key] ??
			(key === "id" || key === "secret" ? "" : replacing?.[key]) ??
			""
		)
			.toString()
			.trim();
	const fieldError = (field: Field) => {
		const entered = value(field.key);
		return entered ? (field.check?.(entered) ?? null) : null;
	};
	const complete = fields.every(
		(field) => field.optional || (value(field.key) && !fieldError(field)),
	);
	const fieldsDisabled = busy || result?.ok;
	const clearFeedback = () => {
		setResult(null);
		setError(null);
	};
	const close = (next: boolean) => {
		if (!next) {
			setValues({});
			clearFeedback();
		}
		onOpenChange(next);
	};
	return (
		<Dialog open={open} onOpenChange={close}>
			<DialogContent size="sm" showCloseButton>
				<DialogHeader>
					<DialogTitle>
						{replacing
							? `Replace ${API_KEY_VENDOR_LABELS[activeVendor]} key`
							: "Add your own key"}
					</DialogTitle>
					<DialogDescription>
						Tedix tries the key with one short call and saves it only if that
						works. It is stored encrypted; you see only its last four
						characters. {API_KEY_VENDOR_LABELS[activeVendor]} bills you directly
						and Tedix adds no fee.
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={async (event) => {
						event.preventDefault();
						if (!complete || fieldsDisabled) return;
						setBusy(true);
						clearFeedback();
						const settings: ProviderKeySettings = {
							vendor: activeVendor,
							...(activeVendor === "aws-bedrock"
								? { region: value("region") || "us-east-1" }
								: {}),
							...(activeVendor === "azure-openai"
								? {
										endpoint: value("endpoint"),
										deployment: value("deployment"),
										baseModel: value("baseModel") || undefined,
									}
								: {}),
							...(activeVendor === "workers-ai"
								? { accountId: value("accountId") }
								: {}),
						};
						const secret =
							activeVendor === "aws-bedrock"
								? `${value("id")}:${value("secret")}`
								: value("secret");
						try {
							const test = await onSave({
								name: name.trim() || defaultName,
								settings,
								secret,
								model:
									activeVendor === "aws-bedrock"
										? testModel.trim() || undefined
										: undefined,
							});
							setResult(test);
							// Only a refused key needs another one; else the same key is tried again.
							setValues(
								test.ok
									? {}
									: test.status === "auth_failed"
										? { ...values, secret: "" }
										: values,
							);
						} catch (failure) {
							setError(errorText(failure));
						} finally {
							setBusy(false);
						}
					}}
				>
					{!replacing && (
						<label className="grid gap-1.5">
							<Text role="label" weight="medium">
								Provider
							</Text>
							<Select
								value={vendor}
								disabled={fieldsDisabled}
								onValueChange={(next) => {
									setVendor(next as ApiKeyVendor);
									setValues({});
									clearFeedback();
								}}
							>
								<SelectTrigger aria-label="Provider" size="sm">
									<SelectValue>
										{(next) =>
											API_KEY_VENDOR_LABELS[next as ApiKeyVendor] ??
											String(next)
										}
									</SelectValue>
								</SelectTrigger>
								<SelectContent>
									{VENDORS.map((id) => (
										<SelectItem key={id} value={id}>
											{API_KEY_VENDOR_LABELS[id]}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							<Text role="caption" tone="secondary">
								{VENDOR_HELP[activeVendor]}
							</Text>
						</label>
					)}
					<label className="grid gap-1.5">
						<Text role="label" weight="medium">
							Name (optional)
						</Text>
						<Input
							size="sm"
							aria-label="Name"
							maxLength={80}
							placeholder={defaultName}
							value={name}
							disabled={fieldsDisabled}
							onChange={(event) => {
								setName(event.target.value);
								clearFeedback();
							}}
						/>
					</label>
					{fields.map((field) => {
						const invalid = fieldError(field);
						return (
							<label key={field.key} className="grid gap-1.5">
								<Text role="label" weight="medium">
									{field.label}
								</Text>
								<Input
									size="sm"
									type={field.secret ? "password" : "text"}
									autoComplete="off"
									spellCheck={false}
									aria-label={field.label}
									aria-invalid={invalid ? true : undefined}
									placeholder={field.placeholder}
									disabled={fieldsDisabled}
									value={
										values[field.key] ??
										(field.key === "id" || field.key === "secret"
											? ""
											: (replacing?.[field.key] ?? ""))
									}
									onChange={(event) => {
										setValues({
											...values,
											[field.key]: field.fromPaste
												? field.fromPaste(event.target.value)
												: event.target.value,
										});
										clearFeedback();
									}}
								/>
								{invalid && (
									<Text role="caption" tone="error" aria-live="polite">
										{invalid}
									</Text>
								)}
							</label>
						);
					})}
					{activeVendor === "aws-bedrock" && (
						<label className="grid gap-1.5">
							<Text role="label" weight="medium">
								Test model or inference profile (optional)
							</Text>
							<Input
								size="sm"
								maxLength={200}
								value={testModel}
								disabled={fieldsDisabled}
								onChange={(event) => {
									setTestModel(event.target.value);
									clearFeedback();
								}}
							/>
						</label>
					)}
					{KEY_PAGES[activeVendor] && !result?.ok && (
						<Text role="caption" tone="secondary">
							No key yet?{" "}
							<KeyPageLink href={KEY_PAGES[activeVendor]!}>
								Create one at {API_KEY_VENDOR_LABELS[activeVendor]}
							</KeyPageLink>
							{CREDIT_PAGES[activeVendor] && activeVendor !== "google" && (
								<>
									{" and "}
									<KeyPageLink href={CREDIT_PAGES[activeVendor]!}>
										add credit there
									</KeyPageLink>
								</>
							)}
							, then paste the key here.
						</Text>
					)}
					{result && (
						<Alert
							ref={showOutcome}
							variant={result.ok ? "default" : "destructive"}
						>
							<AlertTitle>
								{result.ok
									? "The key works and is saved"
									: replacing
										? "Key not replaced"
										: "Key not saved"}
							</AlertTitle>
							<AlertDescription>
								{result.ok
									? `${result.model ?? "The model"} answered. ${
											replacing
												? "The provider's on/off setting is unchanged."
												: "The provider is on. Pick its model from the model name under the message box for one chat, or change New chats start with on this page."
										}`
									: `${result.error ?? "The provider refused the call."}${
											replacing ? " Your current key is unchanged." : ""
										}`}
								{result.status === "no_credit" &&
									CREDIT_PAGES[activeVendor] && (
										<>
											{" "}
											<KeyPageLink href={CREDIT_PAGES[activeVendor]!}>
												Add credit at {API_KEY_VENDOR_LABELS[activeVendor]}
											</KeyPageLink>
										</>
									)}
							</AlertDescription>
						</Alert>
					)}
					{error && (
						<Alert ref={showOutcome} variant="destructive">
							<AlertTitle>Not saved</AlertTitle>
							<AlertDescription>{error}</AlertDescription>
						</Alert>
					)}
					<DialogFooter>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							onClick={() => close(false)}
						>
							{result?.ok ? "Done" : "Cancel"}
						</Button>
						{result?.ok ? (
							result.id &&
							onShowModels && (
								<Button
									type="button"
									size="sm"
									onClick={() => {
										onShowModels(result.id!);
										close(false);
									}}
								>
									See its models
								</Button>
							)
						) : (
							<Button
								type="submit"
								size="sm"
								disabled={fieldsDisabled || !complete}
								loading={busy}
							>
								Save and test
							</Button>
						)}
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

export function useCodingModelAddDialog() {
	const [importing, setImporting] = useState(false);
	const [adding, setAdding] = useState<{
		open: boolean;
		kind: "subscription" | "local";
	}>({ open: false, kind: "subscription" });
	const [keyDialog, setKeyDialog] = useState<{
		replacing?: { id: string; name: string; settings: ProviderKeySettings };
	} | null>(() =>
		// A link from a reply that ran out of credits opens the key form directly.
		new URLSearchParams(globalThis.location?.search).get("add") === "key"
			? {}
			: null,
	);
	const [gatewayDialog, setGatewayDialog] = useState<{
		replacing?: {
			id: string;
			name: string;
			headerNames?: string[];
			settings: GatewaySettings;
		};
	} | null>(null);
	const replace = (id: string, provider: RunnerProvider) => {
		if (provider?.gateway) {
			const gateway = provider.gateway;
			setGatewayDialog({
				replacing: {
					id,
					name: provider.name,
					headerNames: Object.keys(gateway.headerSecretRefs ?? {}),
					settings:
						gateway.type === "cloudflare-ai-gateway"
							? {
									type: gateway.type,
									accountId: gateway.accountId,
									gatewayId: gateway.gatewayId,
								}
							: { type: gateway.type, baseUrl: gateway.baseUrl },
				},
			});
		} else if (provider?.apiKey) {
			const { secretRef: _ref, ...settings } = provider.apiKey;
			setKeyDialog({
				replacing: { id, name: provider.name, settings },
			});
		}
	};

	return {
		importing,
		setImporting,
		adding,
		setAdding,
		keyDialog,
		setKeyDialog,
		gatewayDialog,
		setGatewayDialog,
		replace,
		closeTemplate: () => setAdding((state) => ({ ...state, open: false })),
	};
}

export function CodingModelAddDialog({
	models,
	dialogs,
	onShowModels,
}: {
	models: CodingModels;
	onShowModels: (id: string) => void;
	dialogs: ReturnType<typeof useCodingModelAddDialog>;
}) {
	const {
		importing,
		setImporting,
		adding,
		setAdding,
		keyDialog,
		setKeyDialog,
		gatewayDialog,
		setGatewayDialog,
	} = dialogs;
	const {
		policy,
		save,
		commit,
		catalogModels,
		providers,
		saveKey,
		saveGateway,
		importGateways,
		canImport,
	} = models;
	return (
		<>
			{keyDialog && canImport && (
				<ProviderKeyDialog
					open
					replacing={keyDialog.replacing?.settings}
					initialName={keyDialog.replacing?.name}
					onOpenChange={(open) => {
						if (!open) setKeyDialog(null);
					}}
					onSave={(input) => saveKey(input, keyDialog.replacing)}
					onShowModels={onShowModels}
				/>
			)}
			{gatewayDialog && (
				<ProviderGatewayDialog
					open
					replacing={gatewayDialog.replacing}
					onOpenChange={(open) => {
						if (!open) setGatewayDialog(null);
					}}
					onSave={(input) => saveGateway(input, gatewayDialog.replacing)}
					onModels={async (id, models) => {
						await save.mutateAsync({
							previous: policy,
							policy: models.reduce(
								(next, model) => addCustomModel(next, id, model),
								policy,
							),
						});
					}}
				/>
			)}
			<AddProviderDialog
				open={adding.open}
				kind={adding.kind}
				onOpenChange={(open) => setAdding((state) => ({ ...state, open }))}
				busy={save.isPending}
				onAdd={(input) => commit(() => addProvider(policy, input).policy)}
				catalogModels={catalogModels}
			/>
			<ProviderOpenCodeImportDialog
				open={importing}
				onOpenChange={setImporting}
				existingIds={Object.keys(providers)}
				onSave={importGateways}
			/>
		</>
	);
}
