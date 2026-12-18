import type { App } from "@tedix/api-contract/schemas/app";
import { type ReactNode, useState } from "react";
import { mcpEndpointUrl } from "@/components/app-widget-preview";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { CodeBlock } from "@/components/kumo/code";
import { Link } from "@/components/kumo/link";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";

type GatewayClient = "claude" | "chatgpt" | "cursor" | "claude-code" | "codex";

const GATEWAY_CLIENTS: readonly {
	value: GatewayClient;
	label: string;
}[] = [
	{ value: "claude", label: "Claude" },
	{ value: "chatgpt", label: "ChatGPT" },
	{ value: "cursor", label: "Cursor" },
	{ value: "claude-code", label: "Claude Code" },
	{ value: "codex", label: "Codex" },
];

function cursorConfigSnippet(name: string, url: string): string {
	return JSON.stringify({ mcpServers: { [name]: { url } } }, null, 2);
}

function Step({ number, children }: { number: number; children: ReactNode }) {
	return (
		<li className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 gap-y-2">
			<span
				aria-hidden="true"
				className="grid size-6 place-items-center rounded-full border border-kumo-line text-kumo-subtle type-tedix-control"
			>
				{number}
			</span>
			<div className="grid min-w-0 gap-2 pt-0.5">{children}</div>
		</li>
	);
}

function StepText({ children }: { children: ReactNode }) {
	return (
		<Text as="p" role="body" className="m-0">
			{children}
		</Text>
	);
}

function Note({ children }: { children: ReactNode }) {
	return (
		<Text as="p" role="body" tone="secondary" className="m-0">
			{children}
		</Text>
	);
}

function CopyCommand({ command }: { command: string }) {
	return (
		<ClipboardText
			className="max-w-full"
			size="sm"
			text={command}
			labels={{ copyAction: "Copy command" }}
			tooltip={{ text: "Copy command" }}
		/>
	);
}

function ExternalLink({
	href,
	children,
}: {
	href: string;
	children: ReactNode;
}) {
	return (
		<Link href={href} target="_blank" rel="noreferrer noopener">
			{children}
		</Link>
	);
}

function GatewayClientSteps({
	client,
	appName,
	name,
	url,
}: {
	client: GatewayClient;
	appName: string;
	name: string;
	url: string;
}) {
	switch (client) {
		case "claude":
			return (
				<>
					<ol className="m-0 grid list-none gap-4 p-0">
						<Step number={1}>
							<StepText>
								In Claude, open{" "}
								<ExternalLink href="https://claude.ai/customize/connectors">
									Customize › Connectors
								</ExternalLink>
								.
							</StepText>
						</Step>
						<Step number={2}>
							<StepText>
								Select <strong>+ Add</strong>, then{" "}
								<strong>Add custom connector</strong>.
							</StepText>
						</Step>
						<Step number={3}>
							<StepText>
								Name it <strong>{appName}</strong>, paste the address above and
								select <strong>Continue</strong>.
							</StepText>
						</Step>
						<Step number={4}>
							<StepText>
								Select <strong>Connect</strong> and sign in with your Tedix
								account.
							</StepText>
						</Step>
					</ol>
					<Note>
						Works in Claude on the web, the desktop app and Cowork. On a Team or
						Enterprise plan, an owner adds it once under Organization settings ›
						Connectors; everyone else only selects Connect.
					</Note>
				</>
			);
		case "chatgpt":
			return (
				<>
					<ol className="m-0 grid list-none gap-4 p-0">
						<Step number={1}>
							<StepText>
								A ChatGPT workspace admin opens{" "}
								<ExternalLink href="https://chatgpt.com/admin/ca">
									Workspace settings › Apps
								</ExternalLink>{" "}
								and creates a custom app with the address above.
							</StepText>
						</Step>
						<Step number={2}>
							<StepText>
								The admin tests it and publishes it to the workspace.
							</StepText>
						</Step>
						<Step number={3}>
							<StepText>
								Each person turns it on in a chat and signs in with their Tedix
								account.
							</StepText>
						</Step>
					</ol>
					<Note>
						Only ChatGPT Business, Enterprise and Edu can add custom apps. Tedix
						has not tested this path yet; if it fails, use Claude or Cursor.
					</Note>
				</>
			);
		case "cursor":
			return (
				<ol className="m-0 grid list-none gap-4 p-0">
					<Step number={1}>
						<StepText>
							Open <code>~/.cursor/mcp.json</code> (create it if it is missing)
							and add:
						</StepText>
						<CodeBlock
							className="w-full min-w-0 max-w-full overflow-auto"
							code={cursorConfigSnippet(name, url)}
							lang="json"
						/>
					</Step>
					<Step number={2}>
						<StepText>
							Restart Cursor. When it asks you to sign in to{" "}
							<strong>{name}</strong>, sign in with your Tedix account.
						</StepText>
					</Step>
				</ol>
			);
		case "claude-code":
			return (
				<ol className="m-0 grid list-none gap-4 p-0">
					<Step number={1}>
						<StepText>In a terminal, run:</StepText>
						<CopyCommand
							command={`claude mcp add --transport http ${name} ${url}`}
						/>
					</Step>
					<Step number={2}>
						<StepText>
							In Claude Code, type <code>/mcp</code>, choose{" "}
							<strong>{name}</strong> and sign in with your Tedix account.
						</StepText>
					</Step>
				</ol>
			);
		case "codex":
			return (
				<ol className="m-0 grid list-none gap-4 p-0">
					<Step number={1}>
						<StepText>In a terminal, run:</StepText>
						<CopyCommand command={`codex mcp add ${name} --url ${url}`} />
					</Step>
					<Step number={2}>
						<StepText>Then sign in with your Tedix account:</StepText>
						<CopyCommand command={`codex mcp login ${name}`} />
					</Step>
				</ol>
			);
	}
}

export function GatewayClientGuides({ app }: { app: App }) {
	const [client, setClient] = useState<GatewayClient>("claude");
	const url = mcpEndpointUrl(app);
	// The slug is the stable short name for config files and commands.
	const name = app.slug;
	return (
		<PageSection aria-labelledby="gateway-connect-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="gateway-connect-title">
						Connect your AI tool
					</SectionTitle>
					<SectionDescription>
						Everyone in your organization uses the same address. Each person
						signs in with their own Tedix account, so the AI tool only sees what
						that person is allowed to see.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<div className="grid min-w-0 gap-2">
				<Text as="span" role="label" tone="secondary">
					Connection address
				</Text>
				<ClipboardText
					className="w-full max-w-xl"
					size="base"
					text={url}
					labels={{ copyAction: "Copy address" }}
					tooltip={{ text: "Copy address" }}
				/>
			</div>
			<Surface className="grid min-w-0 gap-4 p-4">
				<SegmentedControl
					ariaLabel="AI tool"
					value={client}
					onValueChange={setClient}
					options={GATEWAY_CLIENTS}
				/>
				<div className="grid min-w-0 gap-4">
					<GatewayClientSteps
						client={client}
						appName={app.name}
						name={name}
						url={url}
					/>
				</div>
			</Surface>
		</PageSection>
	);
}
