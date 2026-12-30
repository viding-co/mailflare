import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { acknowledgeAnnouncement } from "@/lib/announcements/service";
import { authorizeAnnouncements, type AnnouncementRouteParams } from "../../utils";

export async function POST(request: Request, { params }: AnnouncementRouteParams) {
	const access = await authorizeAnnouncements(request, { admin: false, write: true });
	if (access.error) return access.error;
	if (!(await acknowledgeAnnouncement(getDb(access.env), (await params).id, access.user.id))) return NextResponse.json({ error: "Announcement not found" }, { status: 404 });
	return NextResponse.json({ ok: true });
}
