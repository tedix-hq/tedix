/**
 * Provider admission for the Google model calls a network-enabled skill sends
 * through the skill runtime's outbound proxy: image and video generation,
 * render judging and plain generative calls. apps/api decides who pays from
 * the organization's Providers; the proxy only sends the call that way.
 */

export type SkillMediaProviderAdmissionInput = {
	organizationId: string;
	/** Google model id the call runs, e.g. `veo-3.0-generate-001`. */
	model: string;
	/**
	 * The own key a long-running operation was started on. A poll or import
	 * stays on that key and never moves to another key or to Tedix.
	 */
	pin?: string | null;
};

export type SkillMediaProviderAdmission =
	/** Tedix's Vertex AI project pays, under the platform Vertex budget. */
	| { allowed: true; payer: "tedix" }
	/** The organization's own Google (Gemini API) key pays. */
	| {
			allowed: true;
			payer: "tenant";
			providerKeyId: string;
			apiKey: string;
	  }
	| {
			allowed: false;
			code:
				| "provider_key_unavailable"
				| "provider_spend_limit_reached"
				| "tedix_credits_off";
			message: string;
	  };

/** Usage of one call the organization's own Google key paid. */
export type SkillMediaKeyUsage = {
	organizationId: string;
	providerKeyId: string;
	model: string;
	tediId?: string | null;
	runId?: string | null;
	workItemId?: string | null;
	success: boolean;
	callDurationMs?: number | null;
	tokens?: { inputTokens: number | null; outputTokens: number | null };
	usageKind?: string | null;
	usageUnit?: string | null;
	usageQuantity?: number | null;
};
