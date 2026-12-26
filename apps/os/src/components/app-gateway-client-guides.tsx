import type { App } from "@tedix/api-contract/schemas/app";
import { isLoopbackUrl, LOCAL_DEMO_TOKEN } from "@tedix/auth/local-demo";
import { type ReactNode, useState } from "react";
import { mcpEndpointUrl } from "@/components/app-widget-preview";
import { Alert } from "@/components/kumo/alert";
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
import { isLocalSession } from "@/lib/local-inference";

/** These connect from their provider's servers, not from this computer. */
type HostedClient = "claude" | "chatgpt";
type LocalClient = "cursor" | "claude-code" | "codex";
type GatewayClient = HostedClient | LocalClient;
type ClientOption = { value: GatewayClient; label: string };

const HOSTED_CLIENTS: readonly ClientOption[] = [
	{ value: "claude", label: "Claude" },
	{ value: "chatgpt", label: "ChatGPT" },
];
const LOCAL_CLIENTS: readonly ClientOption[] = [
	{ value: "cursor", label: "Cursor" },
	{ value: "claude-code", label: "Claude Code" },
	{ value: "codex", label: "Codex" },
];
const GATEWAY_CLIENTS = [...HOSTED_CLIENTS, ...LOCAL_CLIENTS];
const LOCAL_GATEWAY_CLIENTS = [...LOCAL_CLIENTS, ...HOSTED_CLIENTS];

/** The tool to use on this computer when a hosted one cannot reach it. */
const LOCAL_ALTERNATIVE: Record<
	HostedClient,
	{ client: LocalClient; title: string; reason: string; hosted: string }
> = {
	claude: {
		client: "claude-code",
		title: "Use Claude Code on this computer",
		reason:
			"Claude on the web, in the desktop app and in Cowork connects from Anthropic's servers, so it can't reach this address.",
		hosted: "Claude",
	},
	chatgpt: {
		client: "codex",
		title: "Use Codex on this computer",
		reason:
			"ChatGPT connects from OpenAI's servers, so it can't reach this address.",
		hosted: "ChatGPT",
	},
};

function cursorConfigSnippet(
	name: string,
	url: string,
	token: string | undefined,
): string {
	const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
	return JSON.stringify({ mcpServers: { [name]: { url, headers } } }, null, 2);
}

function codexConfigSnippet(name: string, url: string, token: string): string {
	return `[mcp_servers.${name}]
url = "${url}"
http_headers = { Authorization = "Bearer ${token}" }`;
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
	localToken,
}: {
	client: GatewayClient;
	appName: string;
	name: string;
	url: string;
	/** Local Tedix has no sign-in; tools send this fixed token instead. */
	localToken: string | undefined;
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
							code={cursorConfigSnippet(name, url, localToken)}
							lang="json"
						/>
					</Step>
					<Step number={2}>
						<StepText>
							{localToken ? (
								<>
									Restart Cursor and check that <strong>{name}</strong> lists
									its tools.
								</>
							) : (
								<>
									Restart Cursor. When it asks you to sign in to{" "}
									<strong>{name}</strong>, sign in with your Tedix account.
								</>
							)}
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
							command={`claude mcp add --transport http ${name} ${url}${localToken ? ` --header "Authorization: Bearer ${localToken}"` : ""}`}
						/>
					</Step>
					<Step number={2}>
						<StepText>
							In Claude Code, type <code>/mcp</code>, choose{" "}
							<strong>{name}</strong> and{" "}
							{localToken
								? "check that it is connected"
								: "sign in with your Tedix account"}
							.
						</StepText>
					</Step>
				</ol>
			);
		case "codex":
			return localToken ? (
				<ol className="m-0 grid list-none gap-4 p-0">
					<Step number={1}>
						<StepText>
							Open <code>~/.codex/config.toml</code> (create it if it is
							missing) and add:
						</StepText>
						<CodeBlock
							className="w-full min-w-0 max-w-full overflow-auto"
							code={codexConfigSnippet(name, url, localToken)}
							lang="bash"
						/>
					</Step>
					<Step number={2}>
						<StepText>
							Restart Codex, type <code>/mcp</code> and check that{" "}
							<strong>{name}</strong> lists its tools.
						</StepText>
					</Step>
				</ol>
			) : (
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
	const url = mcpEndpointUrl(app);
	const localOnly = isLoopbackUrl(url);
	const [client, setClient] = useState<GatewayClient>(
		localOnly ? "claude-code" : "claude",
	);
	const alternative =
		localOnly && (client === "claude" || client === "chatgpt")
			? LOCAL_ALTERNATIVE[client]
			: undefined;
	return (
		<PageSection aria-labelledby="gateway-connect-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="gateway-connect-title">
						Connect your AI tool
					</SectionTitle>
					<SectionDescription>
						{localOnly
							? "This gateway runs on this computer. Only AI tools on this computer can reach its address."
							: "Everyone in your organization uses the same address. Each person signs in with their own Tedix account, so the AI tool only sees what that person is allowed to see."}
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<div className="grid min-w-0 gap-2">
				<Text as="span" role="label" tone="secondary">
					{localOnly
						? "Connection address (this computer only)"
						: "Connection address"}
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
					options={localOnly ? LOCAL_GATEWAY_CLIENTS : GATEWAY_CLIENTS}
				/>
				<div className="grid min-w-0 gap-4">
					{alternative ? (
						<>
							<Alert
								variant="info"
								title="This address only works on this computer"
								description={alternative.reason}
							/>
							<Text as="h3" role="label" className="m-0">
								{alternative.title}
							</Text>
						</>
					) : null}
					<GatewayClientSteps
						client={alternative?.client ?? client}
						appName={app.name}
						// The slug is the stable short name for config files and commands.
						name={app.slug}
						url={url}
						localToken={
							localOnly && isLocalSession() ? LOCAL_DEMO_TOKEN : undefined
						}
					/>
					{alternative ? (
						<Note>
							To use {alternative.hosted} itself, connect it to a gateway with a
							public https address, such as one on Tedix Cloud.
						</Note>
					) : null}
				</div>
			</Surface>
		</PageSection>
	);
}
