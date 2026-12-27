/**
 * Add a custom MCP server by URL using sign-in or an API key.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/kumo/alert";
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
import { KumoSelect } from "@/components/kumo/select";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";

const ADD_FAILED = "Could not add this server. Try again.";
type McpConnectionType = "oauth" | "api_key";
const connectionTypes: Array<{ label: string; value: McpConnectionType }> = [
	{ label: "Sign in with an account", value: "oauth" },
	{ label: "Paste an API key", value: "api_key" },
];
const needsRegistrationReason = (error: unknown) =>
	/would use dynamic client registration/i.test(
		errorMessage(error, ADD_FAILED),
	);

/** Plain-language copy for the API's two OAuth discovery failures. */
function addMcpErrorMessage(error: unknown): string {
	const message = errorMessage(error, ADD_FAILED);
	if (needsRegistrationReason(error)) {
		return "This server registers every new app automatically (Dynamic Client Registration), an older sign-in method. Tedix allows it only with a reason and a review date. Both are saved with your name.";
	}
	if (message.startsWith("OAuth discovery failed")) {
		return "Tedix could not find out how to sign in to this server. Check that the address is the server's MCP address and that the server supports sign-in.";
	}
	return message;
}

/** What a setup link filled in; the person reviews it before adding. */
export type McpServerSetup = { url: string; name: string; scopes: string[] };

const reviewDate = (days: number) =>
	new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

export function AddMcpServerDialog({
	open,
	setup,
	onAdded,
	onClose,
}: {
	open: boolean;
	setup?: McpServerSetup;
	onAdded: (appId: string, connectionType: McpConnectionType) => void;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const urlInput = useRef<HTMLInputElement>(null);
	const [url, setUrl] = useState(setup?.url ?? "");
	const [name, setName] = useState(setup?.name ?? "");
	const [connectionType, setConnectionType] =
		useState<McpConnectionType>("oauth");
	const [askReason, setAskReason] = useState(false);
	const [reason, setReason] = useState("");
	const [reviewBy, setReviewBy] = useState(() => reviewDate(180));
	const mutation = useMutation({
		mutationFn: () =>
			osApi.connections.createProviderFromMcp({
				mcpEndpointUrl: url.trim(),
				name: name.trim(),
				connectionType,
				...(setup?.scopes.length ? { connectionScopes: setup.scopes } : {}),
				...(askReason
					? { dcrException: { justification: reason.trim(), reviewBy } }
					: {}),
			}),
		onSuccess: async ({ appId, provisioning }) => {
			const refresh = queryClient.invalidateQueries({
				queryKey: osQueryKeys.connections(),
			});
			if (provisioning.connectionType === "api_key") await refresh;
			resetForm();
			onAdded(appId, provisioning.connectionType);
		},
		onError: (error) => {
			if (askReason || !needsRegistrationReason(error)) return;
			setAskReason(true);
			if (setup)
				setReason(
					`${name.trim()} only offers automatic app registration for sign-in.`,
				);
		},
	});
	function resetForm() {
		setUrl(setup?.url ?? "");
		setName(setup?.name ?? "");
		setConnectionType("oauth");
		setAskReason(false);
		setReason("");
		setReviewBy(reviewDate(180));
		mutation.reset();
	}

	function dismiss() {
		resetForm();
		onClose();
	}

	const canSubmit =
		url.trim() !== "" &&
		name.trim() !== "" &&
		(!askReason || (reason.trim().length >= 20 && reviewBy !== ""));

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && !mutation.isPending) dismiss();
			}}
		>
			<DialogContent initialFocus={urlInput}>
				<DialogHeader>
					<DialogTitle>Add MCP server</DialogTitle>
					<DialogDescription>
						{setup
							? "Check the address below. Tedix reads its sign-in details, then asks you to approve the connection."
							: "An MCP server lets tedis use the tools of another service. Enter the server's address and choose how Tedix signs in to it."}
					</DialogDescription>
				</DialogHeader>
				<form
					className="space-y-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (canSubmit && !mutation.isPending) mutation.mutate();
					}}
				>
					<Input
						ref={urlInput}
						label="Server address (URL)"
						type="url"
						name="mcpEndpointUrl"
						placeholder="https://example.com/mcp"
						value={url}
						onChange={(event) => setUrl(event.target.value)}
					/>
					<Input
						label="Name"
						type="text"
						name="name"
						maxLength={100}
						value={name}
						onChange={(event) => setName(event.target.value)}
					/>
					{!setup && (
						<KumoSelect<McpConnectionType>
							label="How to sign in"
							items={connectionTypes}
							value={connectionType}
							disabled={mutation.isPending}
							onValueChange={(value) => {
								if (!value) return;
								setConnectionType(value);
								setAskReason(false);
								mutation.reset();
							}}
						/>
					)}
					{mutation.isError && (
						<Alert variant="destructive">
							<AlertDescription data-add-mcp-error>
								{addMcpErrorMessage(mutation.error)}
							</AlertDescription>
						</Alert>
					)}
					{askReason && (
						<>
							<Input
								label="Why you need this server"
								description="At least 20 characters."
								type="text"
								name="registrationReason"
								maxLength={500}
								value={reason}
								onChange={(event) => setReason(event.target.value)}
							/>
							<Input
								label="Review by"
								description="The date someone should check that this server is still needed."
								type="date"
								name="registrationReviewBy"
								min={reviewDate(1)}
								max={reviewDate(365)}
								value={reviewBy}
								onChange={(event) => setReviewBy(event.target.value)}
							/>
						</>
					)}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={dismiss}
							disabled={mutation.isPending}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							loading={mutation.isPending}
							disabled={!canSubmit || mutation.isPending}
						>
							{askReason ? "Allow and add server" : "Add server"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
