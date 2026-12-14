export interface StreamKey {
	tool: string;
	instance: string;
	stream: string;
	generation: number;
}

export const dimensions = ["project", "parent", "request", "model", "provider", "access", "protocol",
	"origin", "entry", "errorClass", "metering", "amountType", "currency"] as const;
export const measures = ["attempt", "input", "output", "cacheRead", "cacheWrite", "total", "durationMs", "amount", "stateOrder"] as const;

export type UsageEvent = {
	session: string;
	id: string;
	time: number;
	kind: string;
	// Reconciliation metadata stays out of the events table and renderer payloads.
	replaces?: string[];
	codexDuplicateOf?: string;
	codexLegacy?: Partial<Record<'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'total', number>>;
	revision?: number;
} & Partial<Record<typeof dimensions[number], string | null> & Record<typeof measures[number], number | null>>;

export function revisedUsage(event: UsageEvent, previous?: UsageEvent) {
	if (previous && previous.id !== event.id) {
		event.replaces = previous.replaces ?? [];
		event.replaces.push(previous.id);
	}
	return event;
}

export interface Batch {
	from: number;
	to: number;
	events: UsageEvent[];
}
