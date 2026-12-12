/**
 * Add a custom MCP server by URL. The API reads the server's OAuth metadata and
 * creates the provider; this dialog only collects the URL and name and turns
 * the two discovery failures into plain next steps.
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
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";

/** Plain-language copy for the API's two OAuth discovery failures. */
function addMcpErrorMessage(error: unknown): string {
	const message = errorMessage(error, "Could not add this MCP server");
	if (/dynamic client registration/i.test(message)) {
		return "This server needs Dynamic Client Registration, which Tedix only allows with a recorded exception. Ask the server's owner to support client ID metadata documents, or ask a Tedix admin to add it with an exception.";
	}
	if (/unable to fetch|authorization_servers|oauth/i.test(message)) {
		return "This server does not publish OAuth metadata. Check the URL points at the MCP endpoint (for example https://example.com/mcp) and that the server supports OAuth sign-in.";
	}
	return message;
}

export function AddMcpServerDialog({
	open,
	onClose,
}: {
	open: boolean;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const urlInput = useRef<HTMLInputElement>(null);
	const [url, setUrl] = useState("");
	const [name, setName] = useState("");
	const mutation = useMutation({
		mutationFn: () =>
			osApi.connections.createProviderFromMcp({
				mcpEndpointUrl: url.trim(),
				name: name.trim(),
				connectionType: "oauth",
			}),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.connections(),
			});
			onClose();
		},
	});
	const canSubmit = url.trim() !== "" && name.trim() !== "";

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && !mutation.isPending) onClose();
			}}
			onOpenChangeComplete={(next) => {
				if (next) return;
				setUrl("");
				setName("");
				mutation.reset();
			}}
		>
			<DialogContent initialFocus={urlInput}>
				<DialogHeader>
					<DialogTitle>Add MCP server</DialogTitle>
					<DialogDescription>
						Enter the server's URL. Tedix reads its sign-in details and adds it
						as a service you can connect.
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
						label="Server URL"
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
					{mutation.isError && (
						<Alert variant="destructive">
							<AlertDescription data-add-mcp-error>
								{addMcpErrorMessage(mutation.error)}
							</AlertDescription>
						</Alert>
					)}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={onClose}
							disabled={mutation.isPending}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							loading={mutation.isPending}
							disabled={!canSubmit || mutation.isPending}
						>
							Add server
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
