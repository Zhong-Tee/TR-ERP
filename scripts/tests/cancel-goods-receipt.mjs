import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'

// Exercise real receipt and FIFO functions in an isolated PostgreSQL database.
const migrations = new URL('../../supabase/migrations/', import.meta.url)
const baseline = (await readFile(new URL('20261104140132_production_baseline.sql', migrations), 'utf8')).replaceAll('\r\n', '\n')
const migration = await readFile(new URL('20261208110000_cancel_goods_receipt.sql', migrations), 'utf8')
const freightMigration = await readFile(new URL('20261208120000_purchase_freight_legs.sql', migrations), 'utf8')
const db = new PGlite()
const run = (sql, params = []) => db.query(sql, params)
const row = async (sql, params) => (await run(sql, params)).rows[0]
const admin = '00000000-0000-0000-0000-000000000001'
const store = '00000000-0000-0000-0000-000000000002'
const itemA = '10000000-0000-0000-0000-000000000001'
const itemB = '10000000-0000-0000-0000-000000000002'

function definition(kind, name) {
  const header = `CREATE ${kind} public.${name}${kind === 'TABLE' ? ' ' : '('}`
  const start = baseline.indexOf(header)
  assert.ok(start >= 0, name)
  const rest = baseline.slice(start)
  const end = rest.match(kind === 'TABLE' ? /\n\);/ : /(?:\n|END )\$\$;/)
  assert.ok(end, name)
  return rest.slice(0, end.index + end[0].length)
}

await db.exec(`
  CREATE ROLE authenticated; CREATE ROLE anon;
  CREATE SCHEMA extensions; CREATE SCHEMA auth;
  CREATE FUNCTION extensions.uuid_generate_v4() RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('test.uid', true), '')::uuid $$;
  CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'authenticated'::text $$;
  CREATE TABLE us_users(id uuid PRIMARY KEY, role text, is_active boolean);
  CREATE TABLE pr_products(id uuid PRIMARY KEY, product_type text, unit_cost numeric, landed_cost numeric, product_code text, product_name text);
  CREATE TABLE st_user_menus(role text, menu_key text, has_access boolean);
  CREATE TABLE roll_material_config_rms(rm_product_id uuid, config_id uuid);
  CREATE TABLE roll_material_configs(id uuid, fg_product_id uuid, sheets_per_roll numeric, cost_per_sheet numeric, updated_at timestamptz, created_at timestamptz);
  CREATE TABLE inv_pr_items(pr_id uuid, product_id uuid, estimated_price numeric);
  CREATE TABLE wms_orders(id uuid PRIMARY KEY, source_order_item_id uuid);
  CREATE SEQUENCE inv_po_cost_correction_no_seq;
`)
for (const name of ['inv_po', 'inv_po_items', 'inv_gr', 'inv_gr_items', 'inv_gr_item_images', 'inv_stock_balances', 'inv_stock_lots', 'inv_stock_movements', 'inv_lot_consumptions', 'inv_receiving_cases', 'inv_po_cost_corrections', 'inv_po_cost_correction_items', 'wms_stock_repair_audit']) {
  await db.exec(definition('TABLE', name))
  if (name !== 'inv_gr_item_images') await db.exec(`ALTER TABLE ${name} ADD PRIMARY KEY (id)`)
}
await db.exec('ALTER TABLE inv_stock_balances ADD UNIQUE (product_id)')
for (const name of ['erp_can_manage_receiving_cases', 'fn_recalc_product_landed_cost', 'fn_auto_convert_rm_to_fg_on_movement', 'fn_consume_stock_fifo', 'rpc_receive_gr_before_cases', 'rpc_receive_gr']) {
  await db.exec(definition('FUNCTION', name))
}
await db.exec(`CREATE TRIGGER trg_auto_convert_rm_to_fg_on_movement AFTER INSERT ON inv_stock_movements
FOR EACH ROW EXECUTE FUNCTION fn_auto_convert_rm_to_fg_on_movement()`)
await db.exec(migration)
assert.equal((await row("SELECT has_function_privilege('anon', 'rpc_cancel_goods_receipt(uuid,boolean,text)', 'execute') AS allowed")).allowed, false)
await run("INSERT INTO us_users VALUES ($1,'superadmin',true), ($2,'store',true)", [admin, store])
await run("INSERT INTO pr_products VALUES ($1,NULL,0,0,'A','Item A'), ($2,NULL,0,0,'B','Item B')", [itemA, itemB])
const login = id => run("SELECT set_config('test.uid',$1,false)", [id])
await login(admin)
const po = async () => {
  const { id } = await row("INSERT INTO inv_po (po_no,status) VALUES (gen_random_uuid()::text,'ordered') RETURNING id")
  await run('INSERT INTO inv_po_items (po_id,product_id,qty,unit_price) VALUES ($1,$2,800,1.20), ($1,$3,1600,1.20)', [id, itemA, itemB])
  return id
}
const receive = async (id, a = 800, b = 1600, shipping = {}) => (await row('SELECT rpc_receive_gr($1,$2,$3) AS result', [id, JSON.stringify([
  { product_id: itemA, qty_received: a, qty_ordered: 800 }, { product_id: itemB, qty_received: b, qty_ordered: 1600 },
]), JSON.stringify(shipping)])).result.id
const cancel = (id, cancelPO = false) => run("SELECT rpc_cancel_goods_receipt($1,$2,'Wrong purchase order quantities')", [id, cancelPO])
const poStatus = async id => (await row('SELECT status FROM inv_po WHERE id=$1', [id])).status
const grStatus = async id => (await row('SELECT status FROM inv_gr WHERE id=$1', [id])).status

const olderPO = await po()
const older = await receive(olderPO)
const wrongPO = await po()
await run('UPDATE inv_po_items SET unit_price=4.20 WHERE po_id=$1', [wrongPO])
const wrong = await receive(wrongPO)
await db.exec('GRANT SELECT, UPDATE ON inv_gr TO authenticated; SET ROLE authenticated;')
await assert.rejects(run("UPDATE inv_gr SET status='cancelled' WHERE id=$1", [wrong]), /ต้องยกเลิกผ่านขั้นตอน/)
await db.exec('RESET ROLE;')
await cancel(wrong, true)
assert.equal(await poStatus(wrongPO), 'cancelled')
assert.equal(await grStatus(wrong), 'cancelled')
assert.equal((await row('SELECT sum(qty_remaining)::int AS qty FROM inv_stock_lots WHERE ref_id=$1', [older])).qty, 2400)
assert.deepEqual(await row('SELECT sum(qty)::int AS qty, sum(total_cost)::int AS cost FROM inv_stock_movements WHERE ref_id=$1', [wrong]), { qty: 0, cost: 0 })
assert.equal((await row('SELECT sum(qty_received_total)::int AS qty FROM inv_po_items WHERE po_id=$1', [wrongPO])).qty, 0)
assert.equal(Number((await row('SELECT fn_get_latest_gr_lot_cost($1) AS cost', [itemA])).cost), 1.2)
await db.exec(migration)
assert.equal(await grStatus(wrong), 'cancelled')
assert.equal(await poStatus(wrongPO), 'cancelled')
assert.deepEqual(await row('SELECT count(*)::int AS entries, sum(qty)::int AS qty FROM inv_stock_movements WHERE ref_id=$1', [wrong]), { entries: 4, qty: 0 })
await assert.rejects(cancel(wrong, true), /ไม่อยู่ในสถานะ/)
await assert.rejects(receive(wrongPO), /ไม่อยู่ในสถานะ/)

const reopenedPO = await po()
const first = await receive(reopenedPO, 400, 800)
const second = await receive(reopenedPO, 400, 800)
await assert.rejects(cancel(second, true), /ยังมีใบรับอื่น/)
await cancel(second)
assert.equal(await poStatus(reopenedPO), 'partial')
await cancel(first)
assert.equal(await poStatus(reopenedPO), 'ordered')
const newGR = await receive(reopenedPO)
await login(store)
await assert.rejects(cancel(newGR, true), /ไม่มีสิทธิ์ยกเลิกใบสั่งซื้อ/)
await login(admin)
await run('UPDATE inv_stock_balances SET reserved=on_hand WHERE product_id=$1', [itemB])
await assert.rejects(cancel(newGR), /ไม่พอกับยอดจอง/)
assert.equal(await grStatus(newGR), 'received')
assert.equal((await row('SELECT sum(qty_remaining)::int AS qty FROM inv_stock_lots WHERE ref_id=$1', [newGR])).qty, 2400)
await run('UPDATE inv_stock_balances SET reserved=0 WHERE product_id=$1', [itemB])

const pick = await row("INSERT INTO inv_stock_movements(product_id,movement_type,qty) VALUES ($1,'pick',-1) RETURNING id", [itemA])
await run('SELECT fn_consume_stock_fifo($1,1,$2)', [itemA, pick.id])
await assert.rejects(cancel(older), /ถูกเบิก ตัดสต็อก/)
await run('UPDATE inv_stock_lots SET qty_remaining=qty_initial WHERE ref_id=$1', [older])
await run('DELETE FROM inv_lot_consumptions WHERE movement_id=$1', [pick.id])
await assert.rejects(cancel(older, true), /ถูกเบิก ตัดสต็อก/)
assert.equal(await grStatus(older), 'received')
assert.equal(await poStatus(olderPO), 'received')

const { id: poItem } = await row('SELECT id FROM inv_po_items WHERE po_id=$1 AND product_id=$2', [reopenedPO, itemA])
const { result } = await row("SELECT rpc_correct_po_unit_costs($1,'Verify cancelled receipts are excluded',$2) AS result", [reopenedPO, JSON.stringify([{ item_id: poItem, new_unit_price: 2.2 }])])
assert.equal(result.items[0].qty_received, 800)
assert.equal(result.items[0].qty_consumed, 0)
assert.equal((await row('SELECT sum(total_cost)::int AS cost FROM inv_stock_movements WHERE ref_id IN ($1,$2)', [first, second])).cost, 0)

await db.exec(definition('FUNCTION', 'erp_can_view_cost'))
await db.exec(freightMigration)
await db.exec(freightMigration)
const freight = async (id, gr, changes, preview = false, expectedLots = null) => (await row(
  "SELECT rpc_save_purchase_freight($1,$2,$3,'Freight invoice',$4,$5,$6) AS result",
  [id, gr, JSON.stringify(changes), expectedLots !== null, preview, expectedLots && JSON.stringify(expectedLots)],
)).result
const lotCost = async (gr, item = itemA) => Number((await row('SELECT unit_cost FROM inv_stock_lots WHERE ref_id=$1 AND product_id=$2', [gr, item])).unit_cost)
const movement = (gr, item = itemA) => row("SELECT qty::int, total_cost FROM inv_stock_movements WHERE ref_id=$1 AND product_id=$2 AND movement_type='gr'", [gr, item])
const receivedPO = await po()
await run('UPDATE inv_po SET total_amount=2880 WHERE id=$1', [receivedPO])
await freight(receivedPO, null, { origin: { amount: 48, rate: 5, currency: 'CNY' }, inbound: 480 })
assert.equal(Number((await row('SELECT grand_total FROM inv_po WHERE id=$1', [receivedPO])).grand_total), 3600)
const roundOne = await receive(receivedPO, 400, 800, { dom_shipping_cost: 120 })
assert.equal(await lotCost(roundOne), 1.6)
await freight(receivedPO, roundOne, { inbound: 720, domestic: 240 })
assert.equal(await lotCost(roundOne), 1.8)
assert.deepEqual(await movement(roundOne), { qty: 400, total_cost: '720.00' })
const roundTwo = await receive(receivedPO, 400, 800)
assert.equal(await lotCost(roundTwo), 1.6)

const outgoing = await row("INSERT INTO inv_stock_movements(product_id,movement_type,qty,unit_cost,total_cost) VALUES ($1,'pick',-100,1.80,-180) RETURNING id", [itemA])
await run('UPDATE inv_stock_lots SET qty_remaining=qty_remaining-100 WHERE product_id=$1 AND ref_id=$2', [itemA, roundOne])
await run('INSERT INTO inv_lot_consumptions(lot_id,movement_id,qty,unit_cost) SELECT id,$1,100,1.80 FROM inv_stock_lots WHERE product_id=$2 AND ref_id=$3', [outgoing.id, itemA, roundOne])
await assert.rejects(freight(receivedPO, roundOne, { domestic: 360 }), /เคยเบิกหรือตัดสต็อก/)
assert.equal(await lotCost(roundOne), 1.8)
const preview = await freight(receivedPO, roundOne, { domestic: 360 }, true)
assert.deepEqual(preview.lot_changes.filter(lot => lot.requires_review).map(lot => [lot.product_code, lot.issued_qty, lot.issued_difference]), [['A', 100, 10]])
assert.equal(await lotCost(roundOne), 1.8)
await assert.rejects(freight(receivedPO, roundOne, { domestic: 370 }, false, preview.lot_changes), /เปลี่ยนระหว่างตรวจสอบ/)
await freight(receivedPO, roundOne, { domestic: 360 }, false, preview.lot_changes)
assert.equal(await lotCost(roundOne), 1.9)
assert.equal(await lotCost(roundTwo), 1.6)
assert.deepEqual(await movement(roundOne), { qty: 400, total_cost: '750.00' })
assert.equal((await row('SELECT total_cost FROM inv_stock_movements WHERE id=$1', [outgoing.id])).total_cost, '-180.00')
assert.equal((await row('SELECT count(*)::int AS count FROM inv_freight_changes WHERE po_id=$1', [receivedPO])).count, 3)

await cancel(roundTwo)
assert.equal((await row('SELECT sum(total_cost)::int AS value FROM inv_stock_movements WHERE ref_id=$1', [roundTwo])).value, 0)
assert.equal(await poStatus(receivedPO), 'partial')
const freightPOItem = await row('SELECT id FROM inv_po_items WHERE po_id=$1 AND product_id=$2', [receivedPO, itemA])
const freightPriceCorrection = await row("SELECT rpc_correct_po_unit_costs($1,'Verify freight in corrected PO total',$2) AS result", [receivedPO, JSON.stringify([{ item_id: freightPOItem.id, new_unit_price: 1.3 }])])
assert.equal(freightPriceCorrection.result.new_grand_total, 3920)
await login(store)
await assert.rejects(freight(receivedPO, roundOne, { inbound: 0 }), /ไม่มีสิทธิ์แก้ไข/)
await db.close()
console.log('GR cancellation and freight checks passed')
