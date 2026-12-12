// A representative Bun workload for the resource measurements: build, serialize, parse and sort records.
interface Row { id: number; name: string; tags: string[]; score: number }
const rows: Row[] = [];
for (let i = 0; i < 400_000; i++) rows.push({ id: i, name: `row-${i}`, tags: [`t${i % 7}`, `g${i % 13}`], score: (i * 7919) % 1000 });
const text = JSON.stringify(rows);
const parsed = JSON.parse(text) as Row[];
parsed.sort((a, b) => a.score - b.score || a.id - b.id);
console.log(`work-ok ${parsed.length} ${text.length}`);
