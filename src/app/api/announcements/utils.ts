import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/cookies";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import type { SessionUser } from "@/lib/auth/types";
import { getEnv } from "@/lib/cloudflare";

export type AnnouncementRouteParams = { params: Promise<{ id: string }> };

export async function authorizeAnnouncements(request: Request, options: { admin: boolean; write: boolean }): Promise<{ env: CloudflareEnv; user: SessionUser; error?: undefined } | { error: NextResponse }> {
	const env = getEnv();
	const user = await requireUser(env, request);
	if (options.admin && user.role !== "admin") return { error: NextResponse.json({ error: "Only administrators can manage announcements" }, { status: 403 }) };
	if (options.write && !hasValidSessionMutationOrigin(request)) return { error: NextResponse.json({ error: "Invalid origin" }, { status: 403 }) };
	return { env, user };
}
