import type { Read } from "./journal_comparison.ts";

// PostgREST cannot UNION the registered physical receipt tables. Lazy-load only
// for this route. Use the existing Edge pooler, never an HTTP-supplied target.
async function connect() {
  const url = Deno.env.get("SUPABASE_DB_URL");
  if (!url) throw new Error("Comparison database unavailable");
  const { default: postgres } = await import("postgres");
  return postgres(url, {
    max: 3,
    prepare: false,
    idle_timeout: 10,
    connect_timeout: 5,
    fetch_types: false,
    types: {
      calendarDate: {
        to: 1082,
        from: [1082],
        serialize: String,
        parse: (date: string) => date,
      },
    },
  });
}
let pool: ReturnType<typeof connect> | undefined;
export async function comparisonReader(): Promise<Read> {
  const sql = await (pool ??= connect().catch((e) => {
    pool = undefined;
    throw e;
  }));
  return async (text, values) =>
    Array.from(await sql.unsafe(text, values)) as Record<string, unknown>[];
}
