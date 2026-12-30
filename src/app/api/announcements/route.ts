import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db";
import { createAnnouncement, listAnnouncements } from "@/lib/announcements/service";
import { getServerTranslator } from "@/lib/i18n/server";
import { authorizeAnnouncements } from "./utils";

/** The email copy must stay under the 10 MB JMAP limit after base64. */
const MAX_ATTACHMENT_BYTES = 7 * 1024 * 1024;
const MAX_SCHEDULE_MS = 366 * 24 * 60 * 60 * 1000;

const createSchema = z.object({
	subject: z.string().trim().min(1).max(200),
	body: z.string().trim().min(1).max(20_000),
	requireAck: z.enum(["true", "false"]).transform((value) => value === "true"),
	scheduledAt: z.string().datetime({ offset: true }).transform((value) => new Date(value)).nullable(),
	recipientIds: z.array(z.string()).min(1).nullable(),
});

export async function GET(request: Request) {
	const access = await authorizeAnnouncements(request, { admin: true, write: false });
	if (access.error) return access.error;
	return NextResponse.json({ announcements: await listAnnouncements(getDb(access.env)) });
}

export async function POST(request: Request) {
	const access = await authorizeAnnouncements(request, { admin: true, write: true });
	if (access.error) return access.error;
	const { env, user } = access;
	const form = await request.formData().catch(() => null);
	let recipientIds: unknown = form?.get("recipientIds") ?? null;
	try {
		if (typeof recipientIds === "string") recipientIds = JSON.parse(recipientIds);
	} catch {
		recipientIds = undefined;
	}
	const parsed = createSchema.safeParse({
		subject: form?.get("subject"),
		body: form?.get("body"),
		requireAck: form?.get("requireAck"),
		scheduledAt: form?.get("scheduledAt") ?? null,
		recipientIds,
	});
	if (!parsed.success) return NextResponse.json({ error: "Enter a subject and a message, and choose at least one recipient" }, { status: 400 });
	const wait = parsed.data.scheduledAt ? parsed.data.scheduledAt.getTime() - Date.now() : null;
	if (wait !== null && (wait <= 0 || wait > MAX_SCHEDULE_MS)) return NextResponse.json({ error: "Choose a time in the coming year" }, { status: 400 });
	const files = form!.getAll("files").filter((file): file is File => file instanceof File && file.size > 0);
	if (files.reduce((total, file) => total + file.size, 0) > MAX_ATTACHMENT_BYTES) return NextResponse.json({ error: "Attachments can be 7 MB in total" }, { status: 413 });

	const t = await getServerTranslator();
	const announcement = await createAnnouncement(env, user, {
		...parsed.data,
		emailNote: parsed.data.requireAck ? t("announcements.emailConfirmNote", { url: env.APP_URL ?? new URL(request.url).origin }) : null,
		attachments: await Promise.all(files.map(async (file) => ({ filename: file.name, type: file.type, content: new Uint8Array(await file.arrayBuffer()) }))),
	});
	if (!announcement) return NextResponse.json({ error: "None of the chosen people has an active account" }, { status: 400 });
	return NextResponse.json({ announcement }, { status: 201 });
}
