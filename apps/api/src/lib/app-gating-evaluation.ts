import {
	type AppGatingMetadata,
	type AppRequirements,
	type ConnectorState,
	type EligibilityBadge,
	type EligibilityResult,
	type OrgState,
	PLAN_HIERARCHY,
	type RequirementMissing,
} from "@tedix/api-contract/schemas/app-gating";

function checkRequirements(
	requires: AppRequirements,
	org: OrgState,
): RequirementMissing[] {
	const missing: RequirementMissing[] = [];

	if (
		requires.plan &&
		PLAN_HIERARCHY[org.plan] < PLAN_HIERARCHY[requires.plan]
	) {
		missing.push({
			type: "plan",
			key: requires.plan,
			detail: `Requires ${requires.plan} plan, org is on ${org.plan}`,
			resolution: {
				action: "upgrade",
				label: `Upgrade to ${requires.plan}`,
				href: "/admin/billing",
			},
		});
	}

	for (const entitlement of requires.entitlements ?? []) {
		if (!org.entitlements.includes(entitlement)) {
			missing.push({
				type: "entitlement",
				key: entitlement,
				detail: `Requires runtime entitlement: ${entitlement}`,
				resolution: {
					action: "enable",
					label: `Enable ${entitlement}`,
					href: "/settings/organization",
				},
			});
		}
	}

	for (const connector of requires.connectors ?? []) {
		const state = org.connectors.find(
			(c) => c.provider === connector && c.active,
		);
		if (!state) {
			missing.push({
				type: "connector",
				key: connector,
				detail: `Requires ${connector} connection`,
				resolution: {
					action: "connect",
					label: `Connect ${connector}`,
					href: `/settings/connectors/${connector}`,
				},
			});
		}
	}

	const scopeEntries = Object.entries(requires.scopes ?? {}) as [
		string,
		string[],
	][];
	for (const [connector, scopes] of scopeEntries) {
		const state = org.connectors.find(
			(c: ConnectorState) => c.provider === connector && c.active,
		);
		if (!state) continue; // Already covered by the connector check.
		// An empty scope list means scope data is unavailable.
		if (state.scopes.length === 0) continue;
		const missingScopes = scopes.filter(
			(s: string) => !state.scopes.includes(s),
		);
		for (const scope of missingScopes) {
			missing.push({
				type: "scope",
				key: `${connector}.${scope}`,
				detail: `Requires ${scope} scope on ${connector}`,
				resolution: {
					action: "connect",
					label: `Re-authorize ${connector} with ${scope}`,
					href: `/settings/connectors/${connector}?scopes=${scopes.join(",")}`,
				},
			});
		}
	}

	for (const feature of requires.features ?? []) {
		if (!org.features.includes(feature)) {
			missing.push({
				type: "feature",
				key: feature,
				detail: `Requires platform feature: ${feature}`,
				resolution: {
					action: "enable",
					label: `Enable ${feature}`,
					href: "/settings/features",
				},
			});
		}
	}

	for (const tool of requires.tools ?? []) {
		if (!org.installedTools.includes(tool)) {
			missing.push({
				type: "tool",
				key: tool,
				detail: `Requires tool: ${tool}`,
				resolution: {
					action: "install",
					label: `Install app providing ${tool}`,
					href: `/marketplace?tool=${tool}`,
				},
			});
		}
	}

	return missing;
}

export function checkAppEligibility(
	metadata: AppGatingMetadata,
	org: OrgState,
): EligibilityResult {
	const { requires, gating, provides } = metadata.tedix;
	const missing = checkRequirements(requires, org);
	const allToolNames = provides.tools.map((t) => t.name);

	if (missing.length === 0) {
		return {
			eligible: true,
			degraded: false,
			missing: [],
			availableTools: allToolNames,
			unavailableTools: [],
		};
	}

	if (gating.mode === "strict") {
		return {
			eligible: false,
			degraded: false,
			missing,
			availableTools: [],
			unavailableTools: allToolNames.map((name) => ({
				name,
				reason: "App requirements not met",
				missing,
			})),
		};
	}

	const degradedSet = new Set(gating.degradedTools ?? []);
	return {
		eligible: true,
		degraded: true,
		missing,
		availableTools: allToolNames.filter((t) => degradedSet.has(t)),
		unavailableTools: allToolNames
			.filter((t) => !degradedSet.has(t))
			.map((name) => ({
				name,
				reason: "Missing requirements for full access",
				missing,
			})),
	};
}

export function getEligibilityBadge(
	result: EligibilityResult,
): EligibilityBadge {
	if (result.eligible && !result.degraded) return "ready";
	if (result.missing.some((m) => m.type === "plan")) return "plan_upgrade";
	return "setup_needed";
}
