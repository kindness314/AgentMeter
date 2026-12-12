export interface StreamKey {
	tool: string;
	instance: string;
	stream: string;
	generation: number;
}

export const dimensions = ["project", "parent", "request", "model", "provider", "access", "protocol",
	"origin", "entry", "errorClass", "metering", "amountType", "currency"] as const;
export const measures = ["attempt", "input", "output", "cacheRead", "cacheWrite", "total", "durationMs", "amount"] as const;

export type UsageEvent = {
	session: string;
	id: string;
	time: number;
	kind: string;
} & Partial<Record<typeof dimensions[number], string | null> & Record<typeof measures[number], number | null>>;

export interface Batch {
	from: number;
	to: number;
	events: UsageEvent[];
}
