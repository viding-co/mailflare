import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { ACCOUNTS_COOKIE, cookieOptions } from "@/lib/auth/accounts";
import { getCurrentUser } from "@/lib/auth/cookies";
import { renewSession, SESSION_COOKIE } from "@/lib/auth/session";
import { getEnv } from "@/lib/cloudflare";
import { getDomainPlatform } from "@/lib/domains/platform";
import { hasPrimaryDomain, userHasMailboxes } from "@/lib/user";
import { getLicenseEntitlements } from "@/lib/licenses/service";
import { missingProfileFields } from "@/lib/profile/setup";
import { hasCloudflareCredentials, isNodeRuntime, isVercelRuntime } from "@/lib/runtime";

export async function GET(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) {
		return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	}

	const [entitlements, setup] = await Promise.all([
		getLicenseEntitlements(env),
		// Authentication remains valid when optional mailbox/setup metadata is unavailable.
		Promise.all([
			userHasMailboxes(env, user.id),
			hasPrimaryDomain(env),
		]).catch((): [boolean, boolean] => [false, true]),
	]);
	const [hasMailboxes, isSetup] = setup;
	const response = NextResponse.json({
		user: {
			id: user.id,
			email: user.email,
			name: user.name,
			timeZone: user.timeZone,
			resetEmail: user.resetEmail,
			forwardingEmail: user.forwardingEmail,
			canForwardEmail: entitlements.canForwardEmail,
			role: user.role,
			isPrimaryAdmin: user.isPrimaryAdmin,
			canManageMailboxes: user.canManageMailboxes,
			canManageDomains: user.canManageDomains,
			canManageUsers: user.canManageUsers,
			calendarEnabled: user.calendarEnabled,
			driveEnabled: user.driveEnabled,
			keyboardShortcutsEnabled: user.keyboardShortcutsEnabled,
			spamProtectionEnabled: user.spamProtectionEnabled,
			spamStrictness: user.spamStrictness,
			showFullRecipientAddresses: user.showFullRecipientAddresses,
			hasAvatar: !!user.avatarKey,
			missingProfile: missingProfileFields(user),
			mfaEnabled: user.totpEnabled,
		},
		runtime: isNodeRuntime(env) ? "node" : isVercelRuntime(env) ? "vercel" : "cloudflare",
		managesDns: hasCloudflareCredentials(env),
		platform: getDomainPlatform(env),
		hasMailboxes,
		isSetup,
	});

	// Every page load asks this, so whoever keeps using the app stays signed in and keeps getting push.
	const jar = await cookies();
	const token = jar.get(SESSION_COOKIE)?.value;
	const renewed = !!token && await renewSession(env, token).catch((error) => {
		console.error("Could not renew the session", error);
		return false;
	});
	if (renewed) {
		response.cookies.set(SESSION_COOKIE, token, cookieOptions());
		const accounts = jar.get(ACCOUNTS_COOKIE)?.value;
		if (accounts) response.cookies.set(ACCOUNTS_COOKIE, accounts, cookieOptions());
	}
	return response;
}
