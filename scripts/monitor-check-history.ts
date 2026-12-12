import { Database } from "bun:sqlite";

const db = new Database(process.argv[2], { readonly: true });
try {
	const row = db.query<{ n: number; total: number }, []>("SELECT count(*) n, sum(total) total FROM events").get();
	if (row?.n !== 2 || row.total !== Number(process.argv[3])) throw Error("Unexpected history after installation");
} finally {
	db.close();
}
