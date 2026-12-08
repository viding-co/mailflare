import type { BookingQuestion, BookingTimeRange } from "@/lib/booking/types";

export type BookingEvent = {
	id: string;
	userId: string;
	name: string;
	slug: string;
	description: string;
	color: string;
	hostIds: string;
	durationMinutes: number;
	location: string;
	weekdays: string;
	startTime: string;
	endTime: string;
	timeRanges: string;
	/** JSON of the event's questions; templates have none. */
	questions?: string;
	timeZone: string;
	enabled: boolean;
	/** The event's own guest confirmation; empty uses the built-in text. */
	confirmationSubject?: string;
	confirmationBody?: string;
	isTemplate?: true;
};

export type BookingForm = {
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
	confirmationSubject: string;
	confirmationBody: string;
};

export type BookingHost = { id: string; name: string; email: string; hasAvatar?: boolean };

export type BookingHostAvatarProps = { host: BookingHost; currentUserId: string; size?: "small" | "medium" };

export type BookingHostMatch = { host: BookingHost | null; error: string };

export type BookingEditorSection = "event" | "duration" | "location" | "availability" | "host" | "questions" | "confirmation" | null;
