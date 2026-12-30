import test from "node:test"
import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import {PGlite} from "@electric-sql/pglite"
test("CAVACAVA snapshot RLS denies direct web access and native input excludes other stores",async()=>{
  const db=new PGlite()
  try{
    await db.exec("create role anon; create role authenticated; create role service_role bypassrls;")
    for(const name of ["manual","tabelog","ikyu"]) await db.exec(`create table public.${name}_reservation_visit_events(id bigint,customer_name text,customer_phone text,visit_at timestamptz,created_at timestamptz,reservation_type text,reservation_detail text,manual_hidden boolean,manual_store_key text);grant select on public.${name}_reservation_visit_events to service_role;`)
    await db.exec("create function public.reservation_visit_store_name(v text) returns text language sql immutable as $$ select (v::jsonb)->>'storeName' $$;")
    await db.exec(readFileSync(new URL("../supabase/migrations/20261230234252_cavacava_toreta_daily_snapshots.sql",import.meta.url),"utf8"))
    await db.exec(`insert into public.tabelog_reservation_visit_events values
      (1,'TestA','000','2027-01-07T09:00Z',now(),'course','{"storeName":"BISTRO CAVA,CAVA"}',false,null),
      (2,'TestB','000','2027-01-07T09:00Z',now(),'course','{"storeName":"Other"}',false,null),
      (3,'TestC','000','2027-01-07T09:00Z',now(),'cancel','{"storeName":"Other"}',true,'bistrocavacava'),
      (4,'TestD','000','2027-01-07T09:00Z',now(),'course','{"storeName":"BISTRO CAVA,CAVA"}',false,'other');`)
    const rows=await db.query("select id from public.cavacava_toreta_native_inputs('2027-01-07T00:00Z','2027-01-08T00:00Z') order by id")
    assert.deepEqual(rows.rows,[{id:1},{id:3}])
    const perms=await db.query("select has_table_privilege('anon','public.cavacava_toreta_daily_snapshots','SELECT') a, has_table_privilege('authenticated','public.cavacava_toreta_daily_snapshots','SELECT') b, has_function_privilege('authenticated','public.cavacava_toreta_native_inputs(timestamptz,timestamptz)','EXECUTE') c")
    assert.deepEqual(perms.rows,[{a:false,b:false,c:false}])
    const rls=await db.query("select relrowsecurity from pg_class where relname='cavacava_toreta_daily_snapshots'")
    assert.equal(rls.rows[0].relrowsecurity,true)
  } finally { await db.close() }
})
