import type { AiGatewayAdmissionPolicy } from "@tedix/api-contract/schemas/tedi-config";

/** Tool execution approval policies */
export interface ToolPolicy {
	runtimeTools?: string[];
	mcpScopes?: string[];
	mcpEndpoints?: string[];
	bash?: "always-allow" | "approve-first-then-allow" | "always-approve";
	browser?: "always-allow" | "always-approve";
	browserEgress?: BrowserHostnamePolicy;
	browserSession?: BrowserSessionPolicy;
	webSearch?: "inherit" | "off";
	github?: "always-allow" | "always-approve";
	deploy?: "always-allow" | "always-approve";
	delegatedWork?: "read" | "write";
	workAttemptGrant?: "low-medium-coding";
}

export type BrowserSessionPolicy =
	| { mode: "dynamic" }
	| { mode: "persistent"; name?: string; keepAliveMs?: number };

export interface BrowserHostnamePolicy {
	allowedHostnames?: string[];
	deniedHostnames?: string[];
}

/** Self-improvement gates */
export interface SelfImprovementPolicy {
	memoryAppend?: "auto" | "approval-required";
	skillRefUpdate?: "auto" | "pr-required" | "pr-and-approval";
	newSkill?: "pr-required" | "pr-and-approval";
	cronJob?: "auto" | "approval-required";
	configChange?: "auto" | "approval-required";
}

/** Operational ceilings; usage limits are monthly credits in billing. */
export interface TediBudgets {
	aiGatewayPolicy?: AiGatewayAdmissionPolicy;
	maxCronJobs?: number;
	maxIterationsPerTask?: number;
	browserBudgetDaily?: number;
}

/** Notification quiet hours */
export interface QuietHours {
	start?: string;
	end?: string;
	timezone?: string;
	emergencyOverride?: boolean;
}

/** Channel configuration (Telegram, Signal, Voice) */
export interface TelegramGroupConfig {
	groupPolicy?: "open" | "allowlist" | "disabled";
	requireMention?: boolean;
	allowFrom?: string[];
	enabled?: boolean;
}

export interface TelegramChannelConfig {
	enabled: boolean;
	botUsername?: string;
	botId?: string;
	dmPolicy?: "pairing" | "allowlist" | "open" | "disabled";
	allowFrom?: string[];
	groupPolicy?: "open" | "allowlist" | "disabled";
	groupAllowFrom?: string[];
	groups?: Record<string, TelegramGroupConfig>;
	requireMention?: boolean;
}

export interface SignalChannelConfig {
	enabled: boolean;
	account?: string;
	cliPath?: string;
	httpUrl?: string;
	dmPolicy?: "pairing" | "allowlist" | "open" | "disabled";
	allowFrom?: string[];
	groupPolicy?: "open" | "allowlist" | "disabled";
	groupAllowFrom?: string[];
	autoStart?: boolean;
	startupTimeoutMs?: number;
	receiveMode?: "native" | "json-rpc";
}

export interface VoiceChannelConfig {
	enabled: boolean;
	/** E.164 numbers allowed to call inbound (e.g. ["+15555550100"]) */
	allowFrom?: string[];
	/** Inbound greeting text spoken when a call connects */
	inboundGreeting?: string;
	/** Inbound policy: "allowlist" (default), "open", "disabled" */
	inboundPolicy?: "allowlist" | "open" | "disabled";
	/** Default outbound mode: "conversation" (multi-turn) or "notify" (one-shot) */
	outboundMode?: "conversation" | "notify";
}

export interface ChannelsConfig {
	[key: string]: unknown;
	telegram?: TelegramChannelConfig;
	signal?: SignalChannelConfig;
	voice?: VoiceChannelConfig;
}

/** Repository configuration for coding agent workloads */
export interface RepoConfig {
	repoUrl: string;
	branch?: string;
	githubRepositoryId?: number;
	githubInstallationId?: number;
	githubAppEnabled?: boolean;
	/** Optional body-specific clone/work location. Workstations derive their own path from repoUrl. */
	worktreePath?: string;
}

/**
 * Per-tedi governance override — a nullable JSON column that wins over the
 * policy pack governance when set. Shape is intentionally extensible; currently
 * only `requiresApproval` is recognized by `deriveRequiresApproval`.
 * Applied by the CTO (or any platform-admin) via `updateTediGovernance`.
 * Cleared (set to null) to revert to pack-derived governance.
 */
export interface TediGovernanceOverride {
	requiresApproval?: boolean;
}

/** Serializable backup handle from Sandbox SDK */
export interface DirectoryBackupHandle {
	id: string;
	dir: string;
}

/** Combined runtime backup handles stored in D1 for sleep/wake. */
export interface BackupHandles {
	runtime?: DirectoryBackupHandle;
	workspace?: DirectoryBackupHandle;
	createdAt: string;
}
