export const SAMPLE_MEMBER_HOST = "member.localhost";

export const SAMPLE_MEMBER_IDENTITY = {
	subject: "demo-sam",
	name: "Sam Rivera",
	email: "sam.rivera@pricepilot.example",
};

export function isSampleMemberHost(hostname: string): boolean {
	return hostname.toLowerCase().replace(/\.$/, "") === SAMPLE_MEMBER_HOST;
}
