import { openHistory } from "../history";

const db = openHistory(process.argv[2]);
db.appendBatch({ tool: "fixture", instance: "i", stream: "s", generation: 1 }, {
	from: 0, to: 1, events: [{ session: "s", id: "1", time: 1, kind: "usage", total: 0 }],
});
db.close();
