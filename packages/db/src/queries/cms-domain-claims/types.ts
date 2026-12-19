export interface CmsDomainClaimKey {
	id: string;
	organizationId: string;
	siteId: string;
}

export interface ReserveCmsDomainClaimParams extends CmsDomainClaimKey {
	hostname: string;
	kind?: "primary" | "www_alias";
	verificationToken: string;
	expiresAt: string;
}
