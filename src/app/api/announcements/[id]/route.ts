import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { cancelAnnouncement, getAnnouncementDetail } from "@/lib/announcements/service";
import { authorizeAnnouncements, type AnnouncementRouteParams } from "../utils";

export async function GET(request: Request, { params }: AnnouncementRouteParams) {
	const access = await authorizeAnnouncements(request, { admin: true, write: false });
	if (access.error) return access.error;
	const announcement = await getAnnouncementDetail(getDb(access.env), (await params).id);
	if (!announcement) return NextResponse.json({ error: "Announcement not found" }, { status: 404 });
	return NextResponse.json({ announcement });
}

export async function DELETE(request: Request, { params }: AnnouncementRouteParams) {
	const access = await authorizeAnnouncements(request, { admin: true, write: true });
	if (access.error) return access.error;
	if (!(await cancelAnnouncement(access.env, (await params).id))) return NextResponse.json({ error: "Only a scheduled announcement can be cancelled" }, { status: 409 });
	return NextResponse.json({ ok: true });
}
