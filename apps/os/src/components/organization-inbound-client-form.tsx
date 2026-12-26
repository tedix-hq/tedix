import { useId, useState } from "react";
import { isClientIdMetadataDocumentUrl } from "@tedix/api-contract/schemas/mcp-grant";
import { Button } from "@/components/kumo/button";
import { DateOnlyPicker } from "@/components/kumo/date-picker";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import type { InboundClientPolicyEntry } from "./organization-inbound-client-policy";

export function OrganizationInboundClientForm({
	servers,
	initialServerId,
	disabled,
	onAdd,
}: {
	servers: readonly (readonly [id: string, slug: string | null])[];
	initialServerId: string;
	disabled: boolean;
	onAdd: (entry: InboundClientPolicyEntry) => void;
}) {
	const id = useId();
	const [draft, setDraft] = useState({
		clientId: "",
		mcpServerId: initialServerId,
		expiresOn: "",
		note: "",
	});
	const draftClientId = draft.clientId.trim();
	const draftServerId = draft.mcpServerId.trim();
	const draftNeedsExpiry =
		draftClientId !== "" && !isClientIdMetadataDocumentUrl(draftClientId);
	const draftExpiry = draft.expiresOn
		? new Date(`${draft.expiresOn}T23:59:59Z`)
		: null;
	function canAdd() {
		return (
			!disabled &&
			draftClientId !== "" &&
			draftServerId !== "" &&
			(draftExpiry ? draftExpiry.getTime() > Date.now() : !draftNeedsExpiry)
		);
	}

	return (
		<div className="space-y-3">
			<div className="grid gap-1">
				<Text as="h3" role="body" weight="medium">
					Add an app by its ID
				</Text>
				<Text role="label" tone="secondary">
					Apps that publish their identity at a web address can stay on the
					list. Other apps register themselves on the fly, so they can only be
					allowed until a date you choose.
				</Text>
			</div>
			<div className="grid gap-3 sm:grid-cols-2">
				<div className="grid gap-2 sm:col-span-2">
					<Label htmlFor={`${id}-client`}>App ID or address</Label>
					<Input
						id={`${id}-client`}
						aria-label="App ID or address"
						value={draft.clientId}
						placeholder="https://app.example/oauth/client.json"
						disabled={disabled}
						onChange={(event) =>
							setDraft({ ...draft, clientId: event.target.value })
						}
					/>
				</div>
				<div className="grid min-w-0 content-start gap-2">
					<Label htmlFor={`${id}-server`}>Connects through</Label>
					{servers.length > 0 ? (
						<Select
							value={draft.mcpServerId}
							disabled={disabled}
							onValueChange={(value) => {
								if (value) setDraft({ ...draft, mcpServerId: String(value) });
							}}
						>
							<SelectTrigger
								id={`${id}-server`}
								aria-label="Connects through"
								className="w-full"
							>
								<SelectValue>
									{servers.find(
										([value]) => value === draft.mcpServerId,
									)?.[1] ?? draft.mcpServerId}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{servers.map(([value, slug]) => (
									<SelectItem key={value} value={value}>
										{slug ?? value}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					) : (
						<Input
							id={`${id}-server`}
							aria-label="Connects through"
							value={draft.mcpServerId}
							placeholder="Server ID"
							disabled={disabled}
							onChange={(event) =>
								setDraft({ ...draft, mcpServerId: event.target.value })
							}
						/>
					)}
				</div>
				<div className="grid min-w-0 content-start gap-2">
					<Label htmlFor={`${id}-expires`}>
						{draftNeedsExpiry ? "Allow until" : "Allow until (optional)"}
					</Label>
					<DateOnlyPicker
						id={`${id}-expires`}
						aria-label="Allow until"
						value={draft.expiresOn}
						disabled={disabled}
						onChange={(expiresOn) => setDraft({ ...draft, expiresOn })}
					/>
				</div>
				<div className="grid gap-2 sm:col-span-2">
					<Label htmlFor={`${id}-note`}>Why (optional)</Label>
					<Input
						id={`${id}-note`}
						aria-label="Why (optional)"
						value={draft.note}
						maxLength={500}
						disabled={disabled}
						onChange={(event) =>
							setDraft({ ...draft, note: event.target.value })
						}
					/>
				</div>
			</div>
			<Button
				variant="secondary"
				disabled={!canAdd()}
				onClick={() => {
					if (!canAdd()) return;
					onAdd({
						mcpServerId: draftServerId,
						clientId: draftClientId,
						...(draftExpiry ? { expiresAt: draftExpiry.toISOString() } : {}),
						...(draft.note.trim() ? { note: draft.note.trim() } : {}),
					});
					setDraft({ ...draft, clientId: "", expiresOn: "", note: "" });
				}}
			>
				Add to the list
			</Button>
		</div>
	);
}
