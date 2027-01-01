/** Addresses that may be installed on an iPhone. Keep in step with ALLOWED_USERS on the ActiveSync server. */
export function iphoneAccounts(env: Pick<CloudflareEnv, "ACTIVESYNC_URL" | "ACTIVESYNC_ACCOUNTS">): string[] {
	if (!env.ACTIVESYNC_URL) return [];
	return (env.ACTIVESYNC_ACCOUNTS ?? "").toLowerCase().split(",").map((address) => address.trim()).filter(Boolean);
}
