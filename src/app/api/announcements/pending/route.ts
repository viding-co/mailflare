import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { listPendingAnnouncements } from "@/lib/announcements/service";
import { authorizeAnnouncements } from "../utils";

export async function GET(request: Request) {
	const access = await authorizeAnnouncements(request, { admin: false, write: false });
	if (access.error) return access.error;
	return NextResponse.json({ announcements: await listPendingAnnouncements(getDb(access.env), access.user.id) });
}
