import type { SessionUser } from "@/lib/auth/types";

export type BookingQuestionType = "short_text" | "long_text" | "phone";

export type BookingQuestion = { id: string; label: string; type: BookingQuestionType; required: boolean };

export type BookingEventInput = {
	name: string;
	slug: string;
	description: string;
	color: string;
	hostIds: string[];
	durationMinutes: number;
	location: string;
	weekdays: number[];
	startTime: string;
	endTime: string;
	timeRanges: BookingTimeRange[];
	questions: BookingQuestion[];
	timeZone: string;
	enabled: boolean;
};

export type BookingTimeRange = { startTime: string; endTime: string };

export type BookingEventRecord = BookingEventInput & {
	id: string;
	userId: string;
};

export type ExistingCalendarEvent = typeof import("@/db/schema").calendarEvents.$inferSelect;

export type BookingToolName = "list_booking_events" | "get_booking_slots" | "create_booking_event" | "update_booking_event" | "delete_booking_event" | "book_booking_slot";

export type BookingToolContext = {
	env: CloudflareEnv;
	user: SessionUser;
	/** Origin of the public booking links and confirmation emails. */
	origin: string;
};
