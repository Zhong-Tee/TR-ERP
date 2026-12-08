import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'

const migrations = new URL('../../supabase/migrations/', import.meta.url)
const baseline = await readFile(new URL('20261104140132_production_baseline.sql', migrations), 'utf8')
const migration = await readFile(new URL('20261209100000_stock_transfer_snapshots.sql', migrations), 'utf8')
const db = new PGlite()
const row = async (query, args = []) => (await db.query(query, args)).rows[0]

const actor = '00000000-0000-0000-0000-000000000001'
const from = '10000000-0000-0000-0000-000000000001'
const to = '10000000-0000-0000-0000-000000000002'
const blue = '20000000-0000-0000-0000-000000000001'
const pink = '20000000-0000-0000-0000-000000000002'

await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${actor}'::uuid $$;
  CREATE FUNCTION can_manage_warehouse_locations() RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('test.denied', true) IS DISTINCT FROM 'yes' $$;
  CREATE SEQUENCE transfer_no;
  CREATE FUNCTION fn_next_stock_transfer_no() RETURNS text LANGUAGE sql AS $$ SELECT nextval('transfer_no')::text $$;
`)
for (const name of ['wh_location_stock', 'wh_stock_transfers', 'wh_stock_transfer_items']) {
  const table = baseline.match(new RegExp(`CREATE TABLE public\\.${name} \\([\\s\\S]*?\\r?\\n\\);`))?.[0]
  await db.exec(table)
}
await db.exec(`
  ALTER TABLE wh_location_stock ADD PRIMARY KEY(product_id,location_id);
  ALTER TABLE wh_stock_transfers ADD PRIMARY KEY(id);
  ALTER TABLE wh_stock_transfer_items ADD PRIMARY KEY(id), ADD UNIQUE(transfer_id,product_id);
`)
const cancelFunction = baseline.match(/CREATE FUNCTION public\.rpc_cancel_stock_transfer\([\s\S]*?\r?\n\$\$;/)?.[0]
await db.exec(cancelFunction)
await db.exec(migration)
await db.exec(migration)

const transfer = async (items, post = true) => (await row('SELECT rpc_create_stock_transfer($1,$2,$3,null,$4) AS id', [from, to, JSON.stringify(items), post])).id
const post = (id, expected) => db.query('SELECT rpc_post_stock_transfer($1,$2)', [id, JSON.stringify(expected)])
const changeStock = (product, location, qty) => db.query('INSERT INTO wh_location_stock(product_id,location_id,qty) VALUES ($1,$2,$3) ON CONFLICT(product_id,location_id) DO UPDATE SET qty=excluded.qty', [product, location, qty])
const stock = async (product, location) => Number((await row('SELECT qty FROM wh_location_stock WHERE product_id=$1 AND location_id=$2', [product, location]))?.qty ?? 0)
const snap = async (id, product) => (await row(`SELECT ARRAY[source_qty_before,source_qty_after,destination_qty_before,destination_qty_after] AS qty
  FROM wh_stock_transfer_items WHERE transfer_id=$1 AND product_id=$2`, [id, product])).qty.map(value => value == null ? null : Number(value))
const expected = (product_id, qty, source_qty_before, destination_qty_before) => ({ product_id, qty, source_qty_before, destination_qty_before })

await changeStock(blue, from, 800)
await changeStock(blue, to, 369)
await changeStock(pink, from, 100)
const confirmedItems = [expected(blue, 800, 800, 369), expected(pink, 25.5, 100, 0)]
await assert.rejects(transfer([confirmedItems[0], expected(pink, 25.5, 100, 15)]), /ยอดหรือรายการสินค้าเปลี่ยน/)
assert.equal(await stock(blue, from), 800)
assert.equal(await stock(blue, to), 369)
assert.equal((await row('SELECT count(*)::int AS count FROM wh_stock_transfers')).count, 0)
const posted = await transfer(confirmedItems)
assert.deepEqual(await snap(posted, blue), [800, 0, 369, 1169])
assert.deepEqual(await snap(posted, pink), [100, 74.5, 0, 25.5])

await changeStock(pink, to, 27)
const draft = await transfer([{ product_id: pink, qty: 10 }], false)
assert.deepEqual(await snap(draft, pink), [null, null, null, null])
await assert.rejects(post(draft, [expected(pink, 10, 74.5, 25.5)]), /ยอดหรือรายการสินค้าเปลี่ยน/)
assert.equal((await row('SELECT status FROM wh_stock_transfers WHERE id=$1', [draft])).status, 'draft')
await post(draft, [expected(pink, 10, 74.5, 27)])
await db.query('SELECT rpc_cancel_stock_transfer($1,null)', [draft])
assert.equal(await stock(pink, to), 27)
assert.deepEqual(await snap(draft, pink), [74.5, 64.5, 27, 37])

const legacy = await transfer([{ product_id: pink, qty: 5 }], false)
await db.query('SELECT rpc_post_stock_transfer($1)', [legacy])
assert.deepEqual(await snap(legacy, pink), [74.5, 69.5, 27, 32])
await db.exec("SELECT set_config('test.denied','yes',false)")
await assert.rejects(transfer([{ product_id: pink, qty: 1 }]), /ไม่มีสิทธิ์/)
await db.close()
console.log('Stock transfer snapshot checks passed')
