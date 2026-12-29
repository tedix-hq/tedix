import { Computer } from "@/lib/this-computer";
import { CaretDown, Plus } from "@phosphor-icons/react";
import type { ModelsDevModel } from "@tedix/api-contract/schemas/models-dev";
import { catalogForProvider } from "./coding-models-shared";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Input } from "@/components/kumo/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { PROVIDER_TEMPLATES } from "@/lib/runner-policy";

export function AddProviderMenu({
	busy,
	canEdit,
	onKey,
	onGateway,
	onImport,
	onTemplate,
}: {
	busy: boolean;
	canEdit: boolean;
	onKey: () => void;
	onGateway: () => void;
	onImport: () => void;
	onTemplate: (kind: "subscription" | "local") => void;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger render={<Button disabled={busy} />}>
				<Plus aria-hidden size={14} />
				Add provider
				<CaretDown aria-hidden size={12} />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-72">
				<DropdownMenuGroup>
					<MenuChoice
						onClick={onKey}
						title="Your key"
						detail="An API key from OpenAI, Anthropic, Google, Azure, Amazon or Cloudflare. They bill you."
					/>
					{canEdit && (
						<>
							<MenuChoice
								onClick={onGateway}
								title="Your gateway"
								detail="Cloudflare AI Gateway, OpenRouter, LiteLLM or Portkey."
							/>
							<MenuChoice
								onClick={() => onTemplate("subscription")}
								title="Subscription"
								detail="A Codex, Claude, Devin or Antigravity plan signed in on one of your computers."
							/>
							<MenuChoice
								onClick={() => onTemplate("local")}
								title="Local"
								detail="OpenCode with a model server on your own machines."
							/>
						</>
					)}
					<MenuChoice
						onClick={onImport}
						title="Import from OpenCode"
						detail="Paste opencode.json to add its gateways and models."
					/>
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function MenuChoice({
	title,
	detail,
	onClick,
}: {
	title: string;
	detail: string;
	onClick: () => void;
}) {
	return (
		<DropdownMenuItem onClick={onClick} className="items-start py-2">
			<span className="grid gap-0.5">
				<Text as="span" role="control" weight="medium">
					{title}
				</Text>
				<Text as="span" role="caption" tone="secondary">
					{detail}
				</Text>
			</span>
		</DropdownMenuItem>
	);
}

type SetupFormProps = {
	catalogModels: ModelsDevModel[];
	kind: "subscription" | "local";
	onOpenChange: (open: boolean) => void;
	busy: boolean;
	onAdd: (input: { templateKey: string; name: string }) => void;
};

export function AddProviderDialog({
	open,
	...form
}: SetupFormProps & { open: boolean }) {
	return (
		<Dialog open={open} onOpenChange={form.onOpenChange}>
			<DialogContent size="sm" showCloseButton>
				<DialogHeader>
					<DialogTitle>
						{form.kind === "local" ? "Add a local model" : "Add a subscription"}
					</DialogTitle>
					<DialogDescription>
						{form.kind === "local"
							? "OpenCode runs the model on your own machines. Pick where it gets its model and give it a name."
							: "Your computers sign in to the plan; Tedix never holds the login. Pick the plan and give it a name."}
					</DialogDescription>
				</DialogHeader>
				<SetupForm key={form.kind} {...form} />
			</DialogContent>
		</Dialog>
	);
}

// Keep the draft and catalog lookup inside the mounted dialog content.
function SetupForm({
	kind,
	onOpenChange,
	busy,
	onAdd,
	catalogModels,
}: SetupFormProps) {
	const templates = PROVIDER_TEMPLATES.filter((t) => t.provider.kind === kind);
	const [templateKey, setTemplateKey] = useState("");
	const [name, setName] = useState("");
	const template = templates.find((t) => t.key === templateKey) ?? templates[0];
	const listed = template
		? catalogForProvider(catalogModels, template.provider)
		: [];
	const canAdd = !busy && Boolean(template && name.trim());
	return (
		<form
			className="grid gap-4"
			onSubmit={(event) => {
				event.preventDefault();
				if (canAdd && template) onAdd({ templateKey: template.key, name });
			}}
		>
			<label className="grid gap-1.5">
				<Text role="label" weight="medium">
					{kind === "local" ? "Model source" : "Plan"}
				</Text>
				<Select
					value={template?.key ?? ""}
					onValueChange={(value) => setTemplateKey(String(value))}
				>
					<SelectTrigger
						aria-label={kind === "local" ? "Model source" : "Plan"}
						size="sm"
					>
						<SelectValue>
							{(value) =>
								templates.find((t) => t.key === value)?.label ?? String(value)
							}
						</SelectValue>
					</SelectTrigger>
					<SelectContent>
						{templates.map((t) => (
							<SelectItem key={t.key} value={t.key}>
								{t.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</label>
			{listed.length > 0 && (
				<Text role="caption" tone="secondary">
					{listed.length} models from models.dev will be listed, for example{" "}
					{listed
						.slice(0, 3)
						.map((m) => m.name)
						.join(", ")}
					.
				</Text>
			)}
			<label className="grid gap-1.5">
				<Text role="label" weight="medium">
					Name
				</Text>
				<Input
					size="sm"
					value={name}
					onChange={(event) => setName(event.target.value)}
					placeholder={
						kind === "local" ? `e.g. Studio ${Computer}` : "e.g. Team Codex"
					}
				/>
			</label>
			<DialogFooter>
				<Button
					type="button"
					size="sm"
					variant="ghost"
					onClick={() => onOpenChange(false)}
				>
					Cancel
				</Button>
				<Button type="submit" size="sm" disabled={!canAdd} loading={busy}>
					Add provider
				</Button>
			</DialogFooter>
		</form>
	);
}
