import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "@tedix/api-contract/utils/is-record";

export type VaultCliId = "pass-cli" | "op";

export interface VaultCliStatus {
	id: VaultCliId;
	name: string;
	found: boolean;
	signedIn: boolean;
	account?: string;
}

const VAULT_SPECS: readonly {
	id: VaultCliId;
	name: string;
	candidates: (home: string) => string[];
}[] = [
	{
		id: "pass-cli",
		name: "Password manager (pass-cli)",
		candidates: (home) => [
			"pass-cli",
			join(home, ".local", "bin", "pass-cli"),
			"/opt/homebrew/bin/pass-cli",
			"/usr/local/bin/pass-cli",
		],
	},
	{
		id: "op",
		name: "1Password CLI",
		candidates: (home) => [
			"op",
			join(home, ".local", "bin", "op"),
			"/opt/homebrew/bin/op",
			"/usr/local/bin/op",
		],
	},
];

export function findVaultCommand(
	id: VaultCliId,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const spec = VAULT_SPECS.find((entry) => entry.id === id);
	if (!spec) return undefined;
	const home = homedir();
	for (const candidate of spec.candidates(home)) {
		const probe = spawnSync(candidate, ["--version"], {
			stdio: "ignore",
			timeout: 5_000,
			env,
		});
		if (probe.status === 0) return candidate;
	}
	return undefined;
}

export function vaultCliStatuses(
	env: NodeJS.ProcessEnv = process.env,
): VaultCliStatus[] {
	return VAULT_SPECS.map((spec) => {
		const command = findVaultCommand(spec.id, env);
		if (!command)
			return {
				id: spec.id,
				name: spec.name,
				found: false,
				signedIn: false,
			};
		if (spec.id === "pass-cli") {
			const info = spawnSync(command, ["info", "--output", "json"], {
				encoding: "utf8",
				timeout: 10_000,
				env,
			});
			if (info.status === 0) {
				try {
					const parsed = JSON.parse(info.stdout) as unknown;
					const account = isRecord(parsed)
						? typeof parsed.email === "string" && parsed.email
							? parsed.email
							: typeof parsed.username === "string" && parsed.username
								? parsed.username
								: undefined
						: undefined;
					return {
						id: spec.id,
						name: spec.name,
						found: true,
						signedIn: true,
						...(account ? { account } : {}),
					};
				} catch {
					return {
						id: spec.id,
						name: spec.name,
						found: true,
						signedIn: true,
					};
				}
			}
			return { id: spec.id, name: spec.name, found: true, signedIn: false };
		}
		const whoami = spawnSync(
			command,
			["--cache=false", "whoami", "--format=json"],
			{
				encoding: "utf8",
				timeout: 10_000,
				env,
			},
		);
		if (whoami.status === 0) {
			try {
				const parsed = JSON.parse(whoami.stdout) as unknown;
				const account =
					isRecord(parsed) && typeof parsed.email === "string"
						? parsed.email
						: undefined;
				return {
					id: spec.id,
					name: spec.name,
					found: true,
					signedIn: true,
					...(account ? { account } : {}),
				};
			} catch {
				return { id: spec.id, name: spec.name, found: true, signedIn: true };
			}
		}
		return { id: spec.id, name: spec.name, found: true, signedIn: false };
	});
}

/**
 * Resolves a single `pass://...` or `op://...` reference using the local
 * password manager CLI. Never logs or embeds the resolved secret value in errors.
 */
export function resolveVaultSecretReference(
	reference: string,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const trimmed = reference.trim();
	if (trimmed.startsWith("pass://")) {
		const command = findVaultCommand("pass-cli", env);
		if (!command)
			throw new Error("Install pass-cli on this Mac to load team credentials.");
		const scratch = mkdtempSync(join(tmpdir(), "tedix-vault-"));
		const templateFile = join(scratch, "in.tpl");
		const outFile = join(scratch, "out.txt");
		try {
			writeFileSync(templateFile, trimmed, { mode: 0o600 });
			const injected = spawnSync(
				command,
				[
					"inject",
					"-f",
					"--file-mode",
					"0600",
					"-i",
					templateFile,
					"-o",
					outFile,
				],
				{ encoding: "utf8", timeout: 45_000, env },
			);
			if (injected.status !== 0)
				throw new Error(
					"Sign in to your password manager first so Tedix can set up team credentials.",
				);
			const value = readFileSync(outFile, "utf8").trim();
			if (!value || value === trimmed)
				throw new Error(
					"The shared credential reference could not be read from your password manager. Check that the shared vault is shared with your account.",
				);
			return value;
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	}
	if (trimmed.startsWith("op://")) {
		const command = findVaultCommand("op", env);
		if (!command)
			throw new Error(
				"Install 1Password CLI on this Mac to load team credentials.",
			);
		const read = spawnSync(
			command,
			["--cache=false", "read", "--no-newline", trimmed],
			{ encoding: "utf8", timeout: 45_000, env },
		);
		const value = (read.stdout ?? "").trim();
		if (read.status !== 0 || !value)
			throw new Error(
				"Unlock or sign in to 1Password on this Mac so Tedix can set up team credentials.",
			);
		return value;
	}
	throw new Error(
		"Unsupported secret reference; expected a pass:// or op:// reference.",
	);
}
