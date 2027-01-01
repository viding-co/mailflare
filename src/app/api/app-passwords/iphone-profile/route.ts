import { NextResponse } from "next/server";
import { requireSessionUser } from "@/lib/api/auth";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { iphoneAccounts } from "@/lib/auth/iphone-accounts";
import { getEnv } from "@/lib/cloudflare";
import { authError } from "@/lib/http/auth-error";
import { readJsonBody } from "@/lib/http/request";
import { iphoneProfileSchema } from "@/lib/validators";

/**
 * Ask the ActiveSync server for an Apple profile that adds this mailbox to an iPhone. It tries the app
 * password first and answers with a short-lived link, so the password never appears in an address.
 */
export async function POST(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const parsed = iphoneProfileSchema.safeParse(await readJsonBody(request, 1024).catch(() => null));
	if (!parsed.success) return authError("invalid_request", 400);
	const { email, key } = parsed.data;
	if (!iphoneAccounts(env).includes(email)) return NextResponse.json({ error: "Not available for this address" }, { status: 403 });

	try {
		const response = await fetch(`${env.ACTIVESYNC_URL}/pasang`, { method: "POST", body: new URLSearchParams({ email, password: key }), signal: AbortSignal.timeout(20_000) });
		if (!response.ok) throw new Error(`status ${response.status}`);
		const { url } = (await response.json()) as { url: string };
		return NextResponse.json({ url }, { headers: { "Cache-Control": "no-store" } });
	} catch (error) {
		console.warn("iPhone profile not created", error);
		return NextResponse.json({ error: "Could not prepare the iPhone profile" }, { status: 502 });
	}
}
