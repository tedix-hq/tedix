import type {
	ApiKeyVendor,
	RunnerProviderApiKey,
} from "@tedix/api-contract/schemas/runner-policy";
import { useState } from "react";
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
import { API_KEY_VENDOR_LABELS } from "@/lib/runner-policy";

/** Key settings without the secret name, which Tedix picks per vendor. */
export type ProviderKeySettings = Omit<RunnerProviderApiKey, "secretRef">;

export type ProviderKeyTest = {
	ok: boolean;
	model: string | null;
	error?: string;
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
};

/** What each vendor asks for. `id` and `secret` become the stored key. */
const VENDOR_FIELDS: Record<ApiKeyVendor, Field[]> = {
	"aws-bedrock": [
		{ key: "id", label: "Access key id", placeholder: "AKIA…" },
		{ key: "secret", label: "Secret access key", secret: true },
		{
			key: "region",
			label: "Region",
			placeholder: "us-east-1",
			optional: true,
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
		{ key: "accountId", label: "Account id" },
		{ key: "secret", label: "API token", secret: true },
	],
	google: [
		{ key: "secret", label: "API key", placeholder: "AIza…", secret: true },
	],
};

const VENDORS = Object.keys(VENDOR_FIELDS) as ApiKeyVendor[];

/** What chat runs on the key once it is saved. */
const CHAT_ON_KEY: Partial<Record<ApiKeyVendor, string>> = {
	"aws-bedrock": " Chat's Amazon Bedrock models then run on your key.",
	anthropic: " Chat's Anthropic models then run on your key.",
	openai: " Chat's OpenAI models then run on your key.",
	google: " Chat's Gemini models then run on your key.",
	"azure-openai":
		" Chat's Azure OpenAI models then run on your resource, each on the deployment named like the model.",
};

/**
 * Add or replace the organization's own key for a model vendor. Saving stores
 * the key as an encrypted organization secret, runs one short live call with
 * it and saves the provider; the key is never shown again, only its hint.
 */
export function ProviderKeyDialog({
	open,
	onOpenChange,
	replacing,
	onSave,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The key being replaced; its vendor and settings stay. */
	replacing?: ProviderKeySettings;
	onSave: (input: {
		settings: ProviderKeySettings;
		secret: string;
	}) => Promise<ProviderKeyTest>;
}) {
	const [vendor, setVendor] = useState<ApiKeyVendor>(
		replacing?.vendor ?? "aws-bedrock",
	);
	const [values, setValues] = useState<Record<string, string>>({});
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<ProviderKeyTest | null>(null);
	const [error, setError] = useState<string | null>(null);
	const activeVendor = replacing?.vendor ?? vendor;
	const fields = VENDOR_FIELDS[activeVendor];
	const value = (key: Field["key"]) =>
		(
			values[key] ??
			(key === "id" || key === "secret" ? "" : replacing?.[key]) ??
			""
		)
			.toString()
			.trim();
	const complete = fields.every((field) => field.optional || value(field.key));
	const close = (next: boolean) => {
		if (!next) {
			setValues({});
			setResult(null);
			setError(null);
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
						Tedix stores the key encrypted and shows only its last four
						characters. Saving runs one short test call through Tedix's AI
						Gateway. The vendor bills these calls to you; Tedix adds no fee.
						{CHAT_ON_KEY[activeVendor] ?? ""}
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={async (event) => {
						event.preventDefault();
						setBusy(true);
						setError(null);
						setResult(null);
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
							const test = await onSave({ settings, secret });
							setResult(test);
							if (test.ok) setValues({});
						} catch (failure) {
							setError(
								failure instanceof Error ? failure.message : String(failure),
							);
						} finally {
							setBusy(false);
						}
					}}
				>
					{!replacing && (
						<label className="grid gap-1.5">
							<Text role="label" weight="medium">
								Vendor
							</Text>
							<Select
								value={vendor}
								onValueChange={(next) => {
									setVendor(next as ApiKeyVendor);
									setValues({});
									setResult(null);
								}}
							>
								<SelectTrigger aria-label="Vendor" size="sm">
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
						</label>
					)}
					{fields.map((field) => (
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
								placeholder={field.placeholder}
								value={
									values[field.key] ??
									(field.key === "id" || field.key === "secret"
										? ""
										: (replacing?.[field.key] ?? ""))
								}
								onChange={(event) =>
									setValues({ ...values, [field.key]: event.target.value })
								}
							/>
						</label>
					))}
					{activeVendor === "workers-ai" && (
						<Text role="caption" tone="secondary">
							Tedix tests this key now. Chat does not route through{" "}
							{API_KEY_VENDOR_LABELS[activeVendor]} keys yet.
						</Text>
					)}
					{result && (
						<Alert variant={result.ok ? "default" : "destructive"}>
							<AlertTitle>
								{result.ok ? "Test call passed" : "Test call failed"}
							</AlertTitle>
							<AlertDescription>
								{result.ok
									? `${result.model ?? "The model"} answered. The key is saved and on.`
									: `${result.error ?? "The vendor refused the call."} The key is saved but off until a test passes.`}
							</AlertDescription>
						</Alert>
					)}
					{error && (
						<Alert variant="destructive">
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
						<Button
							type="submit"
							size="sm"
							disabled={busy || !complete}
							loading={busy}
						>
							Save and test
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
