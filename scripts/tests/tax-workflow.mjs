import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
process.on('uncaughtException',e=>{console.error(e.message,e.where || '');process.exit(1)})
const db=new PGlite()
await db.exec(`
CREATE ROLE anon; CREATE ROLE authenticated;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('test.uid',true),'')::uuid$$;
CREATE TABLE us_users(id uuid PRIMARY KEY,username text,email text,role text);
CREATE TABLE bill_header_settings(id uuid PRIMARY KEY,bill_code text);
CREATE TABLE st_user_menus(role text,menu_key text,menu_name text,has_access boolean,UNIQUE(role,menu_key));
CREATE TABLE or_orders(created_at timestamptz DEFAULT now(),id uuid PRIMARY KEY,bill_no text,status text,admin_user text,total_amount numeric,price numeric,shipping_cost numeric,discount numeric,billing_details jsonb,work_order_id uuid,work_order_name text);
CREATE TABLE ac_verified_slips(id uuid DEFAULT gen_random_uuid(),order_id uuid,is_deleted boolean,validation_status text);
CREATE SCHEMA storage;
CREATE TABLE storage.objects(id uuid DEFAULT gen_random_uuid(),bucket_id text,name text);
CREATE FUNCTION storage.foldername(text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT string_to_array($1,'/') $$;
`)
for(const file of ['695_tax_workflow.sql','696_tax_invoice_numbering.sql']) await db.exec(readFileSync(`supabase/legacy-migrations/pre-baseline-20261104/${file}`,'utf8'))
await db.exec(readFileSync('supabase/migrations/20261105100000_normalize_tax_identity_validation.sql','utf8'))
const actor='10000000-0000-0000-0000-000000000001',sales='10000000-0000-0000-0000-000000000002',head='20000000-0000-0000-0000-000000000001'
const ids=[1,2,3,4,5].map(n=>`30000000-0000-0000-0000-${String(n).padStart(12,'0')}`)
await db.query(`INSERT INTO us_users VALUES ($1,'acc','acc@test','account'),($2,'seller','seller@test','sales-tr'); INSERT INTO bill_header_settings VALUES ($3,'TR')`,[actor,sales,head]).catch(async()=>{
 await db.query(`INSERT INTO us_users VALUES ($1,'acc','acc@test','account'),($2,'seller','seller@test','sales-tr')`,[actor,sales]);await db.query('INSERT INTO bill_header_settings VALUES($1,\'TR\')',[head])
})
await db.exec(`INSERT INTO st_user_menus VALUES('account','account-tax-invoice','tax',true);`)
const identity={request_tax_invoice:true,tax_customer_name:'บริษัททดสอบ',tax_id:'0103563005345',tax_customer_address:'ที่อยู่ทดสอบ'}
for(const id of ids) await db.query(`INSERT INTO or_orders(id,bill_no,status,admin_user,total_amount,price,shipping_cost,discount,billing_details) VALUES($1,$2,'ตรวจสอบแล้ว','seller',1070,1000,70,0,$3)`,[id,id,{...identity,...(id===ids[0]?{withholding_requested:true}:{})}])
const uid=async id=>db.query(`SELECT set_config('test.uid',$1,false)`,[id])
const action=async(id,kind,a,p={})=>{
 const current=(await db.query('SELECT billing_details,total_amount FROM or_orders WHERE id=$1',[id])).rows[0]
 return db.query(`SELECT or_tax_action($1,$2,$3,$4)`,[id,kind,a,{expected_details:current.billing_details,expected_total:current.total_amount,...p}])
}
let assertions=0
async function denied(fn,pattern){await assert.rejects(fn,pattern);assertions++}
await uid(sales)
await denied(()=>action(ids[0],'invoice','approve'),/ไม่มีสิทธิ์เมนู|เฉพาะบัญชี/)
await uid(actor)
await denied(()=>db.query(`UPDATE or_orders SET work_order_name='W1' WHERE id=$1`,[ids[0]]),/รอบัญชี/)
await denied(()=>db.query(`UPDATE or_orders SET billing_details=billing_details||'{"account_confirmed_tax":true}' WHERE id=$1`,[ids[0]]),/ผ่านขั้นตอน TAX/)
await action(ids[0],'invoice','reject',{reason:'แก้ชื่อ'})
await uid(sales)
await action(ids[0],'invoice','resubmit',{tax_customer_name:'บริษัททดสอบ',tax_id:'0103563005345',tax_customer_address:'ที่อยู่ทดสอบ'})
await uid(actor)
await action(ids[0],'invoice','approve')
await denied(()=>db.query(`UPDATE or_orders SET work_order_name='W1' WHERE id=$1`,[ids[0]]),/หัก ณ ที่จ่าย/)
await action(ids[0],'withholding','approve')
await db.query(`UPDATE or_orders SET work_order_name='W1' WHERE id=$1`,[ids[0]])
assert.equal((await db.query(`SELECT receivable_amount,total_amount FROM or_orders WHERE id=$1`,[ids[0]])).rows[0].receivable_amount,'1040.00');assertions++
await db.query(`INSERT INTO ac_verified_slips(order_id,is_deleted,validation_status) VALUES($1,false,'passed')`,[ids[1]])
await denied(()=>db.query(`UPDATE or_orders SET billing_details=billing_details||'{"withholding_requested":true}' WHERE id=$1`,[ids[1]]),/EasySlip/)
for(const id of [ids[1],ids[2]]) await action(id,'invoice','approve')
const snapshot={customerName:identity.tax_customer_name,customerTaxId:identity.tax_id,customerAddress:identity.tax_customer_address,grandTotal:1070}
const issue=async (id,document=snapshot)=>(await db.query(`SELECT (or_issue_tax_invoice($1,$2,'2026-11-04',$3,'FA-1')).*`,[id,head,document])).rows[0]
const a=await issue(ids[1]),b=await issue(ids[2]),same=await issue(ids[1])
assert.equal(a.invoice_no,'TRIV26110001');assert.equal(b.invoice_no,'TRIV26110002');assert.equal(same.invoice_no,a.invoice_no);assertions+=3
await denied(()=>db.query(`UPDATE or_orders SET total_amount=1080 WHERE id=$1`,[ids[1]]),/ออกใบกำกับแล้ว/)
await denied(()=>db.query(`UPDATE or_orders SET billing_details=billing_details||'{"tax_customer_name":"changed"}' WHERE id=$1`,[ids[1]]),/TAX เท่านั้น/)
await db.query(`SELECT or_tax_flow_reference($1,'FA-NEW')`,[ids[1]])
assert.equal((await db.query('SELECT flow_account_reference FROM or_tax_invoices WHERE order_id=$1',[ids[1]])).rows[0].flow_account_reference,'FA-NEW');assertions++
await uid(sales)
await denied(()=>issue(ids[3]),/เฉพาะบัญชี/)

// Load the actual payment function replacements against minimal legacy tables.
await db.exec(`
CREATE TABLE ac_bank_reconciliation_allocations(id uuid DEFAULT gen_random_uuid(),order_id uuid,allocated_amount numeric);
CREATE TABLE ac_order_receipt_certifications(id uuid DEFAULT gen_random_uuid(),order_id uuid,amount numeric,receipt_method text,received_on date,reason text,evidence_reference text,certified_by uuid,revoked_at timestamptz);
CREATE TABLE ac_manual_slip_checks(id uuid DEFAULT gen_random_uuid(),order_id uuid,transfer_amount numeric,transfer_date text,transfer_time text,status text,duplicate_of uuid,approved_order_total numeric);
CREATE TABLE ac_refunds(id uuid DEFAULT gen_random_uuid(),order_id uuid,amount numeric,status text,reason text,rejected_reason text,created_at timestamptz);
CREATE TABLE ac_overpayment_waivers(id uuid DEFAULT gen_random_uuid(),order_id uuid,amount numeric,status text,order_total numeric,paid_amount numeric,invalidated_at timestamptz,rejected_reason text,created_at timestamptz);
CREATE FUNCTION bank_reconciliation_require_authorized_role() RETURNS void LANGUAGE plpgsql AS $$BEGIN RETURN; END$$;
CREATE FUNCTION or_overpayment_paid(uuid) RETURNS numeric LANGUAGE sql STABLE AS $$SELECT 0::numeric$$;
CREATE FUNCTION or_approved_overpayment_amount(uuid) RETURNS numeric LANGUAGE sql STABLE AS $$SELECT 0::numeric$$;
`)
await db.exec(readFileSync('supabase/legacy-migrations/pre-baseline-20261104/697_tax_receivable_payment_paths.sql','utf8'))
await uid(actor)
const availability=(await db.query(`SELECT bank_reconciliation_bill_match_availability($1) info`,[ids[0]])).rows[0].info
assert.equal(availability.bill_amount,1040);assertions++
assert.equal((await db.query(`SELECT bank_auto_match_order_has_capacity($1,1040) ok`,[ids[0]])).rows[0].ok,true);assertions++
assert.equal((await db.query(`SELECT bank_auto_match_order_has_capacity($1,1070) ok`,[ids[0]])).rows[0].ok,false);assertions++
await db.exec(`CREATE TRIGGER test_manual BEFORE INSERT ON ac_manual_slip_checks FOR EACH ROW EXECUTE FUNCTION guard_manual_payment_identity()`)
await db.query(`INSERT INTO ac_manual_slip_checks(order_id,transfer_amount,transfer_date,transfer_time,status) VALUES($1,1040,'2026-11-04','09:00','approved')`,[ids[0]])
assert.equal((await db.query('SELECT approved_order_total FROM ac_manual_slip_checks WHERE order_id=$1',[ids[0]])).rows[0].approved_order_total,'1040.00');assertions++
await denied(()=>db.query(`SELECT bank_certify_receipt($1,1070,'cash','2026-11-04','test',null)`,[ids[0]]),/superadmin/)
await db.query(`UPDATE us_users SET role='superadmin' WHERE id=$1`,[actor])
await denied(()=>db.query(`SELECT bank_certify_receipt($1,1070,'cash','2026-11-04','test',null)`,[ids[0]]),/เกินยอดค้าง/)
await db.query(`SELECT bank_certify_receipt($1,1040,'cash','2026-11-04','test',null)`,[ids[0]])
assert.equal((await db.query(`SELECT bank_auto_match_order_has_capacity($1,1) ok`,[ids[0]])).rows[0].ok,false);assertions++
await db.exec(readFileSync('supabase/legacy-migrations/pre-baseline-20261104/699_tax_queue.sql','utf8'))
const queue=(await db.query(`SELECT or_tax_queue('invoice','issued','',0) result`)).rows[0].result
assert.equal(queue.total,2);assertions++
await db.exec(readFileSync('supabase/migrations/20261105093000_search_tax_queue_identity.sql','utf8'))
// Search applies to all results before paging and counts in both shared views.
for (const mode of ['invoice','sales']) {
 for (const term of ['ทดสอบ','  บริษัททดสอบ  ','0103563005345','01035','0-1035-63005-34-5',ids[1].slice(0,8)]) {
  const result=(await db.query('SELECT or_tax_queue($1,$2,$3,0) result',[mode,'issued',term])).rows[0].result
  assert.equal(result.total,2,`${mode}: ${term}`)
  assert.equal(result.rows.length,2)
  assert.equal(result.counts.issued,2)
  assertions+=3
 }
 const absent=(await db.query('SELECT or_tax_queue($1,$2,$3,0) result',[mode,'issued','no-such-tax-recipient'])).rows[0].result
 assert.equal(absent.total,0);assert.deepEqual(absent.rows,[]);assert.equal(absent.counts.issued,0);assertions+=3
 const next=(await db.query('SELECT or_tax_queue($1,$2,$3,50) result',[mode,'issued','ทดสอบ'])).rows[0].result
 assert.equal(next.total,2);assert.deepEqual(next.rows,[]);assertions+=2
}

// Exercise address relationship checks and receipt ownership.
await db.exec(`CREATE TABLE thai_provinces(id bigint,name_th text);CREATE TABLE thai_districts(id bigint,name_th text,province_id bigint);CREATE TABLE thai_sub_districts(id bigint,name_th text,district_id bigint,zip_code text);CREATE TABLE thai_sub_district_postal_aliases(sub_district_id bigint,zip_code text);INSERT INTO thai_provinces VALUES(10,'กรุงเทพมหานคร');INSERT INTO thai_districts VALUES(1001,'บางแค',10);INSERT INTO thai_sub_districts VALUES(100101,'หลักสอง',1001,'10160');`)
const structured={...identity,tax_address:{sub_district:'หลักสอง',district:'บางแค',province:'กรุงเทพมหานคร',postal_code:'10160'}}
await db.query('SELECT or_tax_validate($1)',[structured]);assertions++
await denied(()=>db.query('SELECT or_tax_validate($1)',[{...structured,tax_address:{...structured.tax_address,postal_code:'99999'}}]),/ไม่สัมพันธ์/)
await denied(()=>db.query('SELECT or_tax_validate($1)',[{...identity,tax_id:'0103563005344'}]),/เลขตรวจสอบ/)
await db.query(`INSERT INTO storage.objects(bucket_id,name) VALUES('tax-evidence',$1)`,[`${ids[1]}/document.pdf`])
await denied(()=>action(ids[0],'withholding','received',{reference:'W1',date:'2026-11-04',file_path:`${ids[1]}/document.pdf`}),/ไม่พบไฟล์แนบของบิลนี้/)
await db.query(`INSERT INTO storage.objects(bucket_id,name) VALUES('tax-evidence',$1)`,[`${ids[0]}/document.pdf`])
await action(ids[0],'withholding','received',{reference:'W1',date:'2026-11-04',file_path:`${ids[0]}/document.pdf`})
await denied(()=>action(ids[0],'withholding','received',{reference:'W1',date:'2026-11-04',file_path:`${ids[0]}/document.pdf`}),/บันทึกรับเอกสารแล้ว/)
await denied(()=>action(ids[3],'invoice','approve',{expected_details:{}}),/ข้อมูลเปลี่ยนแล้ว/)
await action(ids[3],'invoice','approve')
await db.exec(`SELECT set_config('app.tax_write','yes',false)`)
await db.query(`UPDATE or_orders SET billing_details=billing_details||$1 WHERE id=$2`,[{account_confirmed_tax:true,account_confirmed_tax_at:'2026-11-04T00:00:00Z'},ids[4]])
await db.exec(`SELECT set_config('app.tax_write','',false)`)
await denied(()=>issue(ids[3]),/ตรวจทะเบียน/)
await db.query(`SELECT or_tax_initialize_series($1,$2,'2611',42,'checked existing register')`,[ids[3],head])
assert.equal((await issue(ids[3])).invoice_no,'TRIV26110043');assertions++
await denied(()=>db.query(`SELECT or_tax_initialize_series($1,$2,'2611',1,'invalid decrease')`,[ids[3],head]),/ห้ามลดเลข/)
assert.equal((await db.query('SELECT count(*) n FROM or_tax_invoices WHERE order_id=$1',[ids[4]])).rows[0].n,0);assertions++
const otherSales='10000000-0000-0000-0000-000000000003'
await db.query(`INSERT INTO us_users VALUES($1,'other','other@test','sales-pump')`,[otherSales])
await uid(otherSales)
assert.equal((await db.query(`SELECT or_tax_queue('sales','pending','',0) result`)).rows[0].result.total,0);assertions++
for (const term of ['ทดสอบ','0103563005345']) {
 assert.equal((await db.query(`SELECT or_tax_queue('sales','pending',$1,0) result`,[term])).rows[0].result.total,0);assertions++
}
await denied(()=>action(ids[3],'invoice','resubmit',identity),/ไม่มีสิทธิ์จัดการบิลนี้/)
// Recover a manually issued legacy number without consuming a new number.
await db.exec(readFileSync('supabase/migrations/20261104150000_recover_legacy_tax_invoice.sql','utf8'))
const recover = (number, id=ids[4]) => db.query(`SELECT * FROM or_tax_recover_legacy_invoice($1,$2,'2026-11-04',$3,$4,'FA-OLD')`,[id,head,number,snapshot])
await uid(sales)
await denied(()=>recover('OLD-125'),/เฉพาะบัญชี/)
await uid(actor)
const fresh='30000000-0000-0000-0000-000000000099'
await db.query(`INSERT INTO or_orders(id,bill_no,status,total_amount,billing_details) VALUES($1,'NEW','ตรวจสอบแล้ว',1070,$2)`,[fresh,identity])
await denied(()=>recover('OLD-125',fresh),/เฉพาะรายการเก่า/)
await denied(()=>recover(' trIv26110001 '),/ถูกใช้แล้ว/)
await denied(()=>recover('  '),/กรุณากรอก/)
assert.equal((await recover(' OLD-125 ')).rows[0].invoice_no,'OLD-125');assertions++
assert.equal((await db.query('SELECT last_number FROM or_tax_invoice_counters WHERE header_id=$1 AND period=$2',[head,'2611'])).rows[0].last_number,43);assertions++
assert.equal((await db.query('SELECT billing_details FROM or_orders WHERE id=$1',[ids[4]])).rows[0].billing_details.erp_tax_invoice_no,'OLD-125');assertions++
await denied(()=>recover('OLD-126'),/มีเลขใบกำกับ/)
// Real Account role (not superadmin) can approve/reject formatted legacy IDs.
await db.query(`UPDATE us_users SET role='account' WHERE id=$1`,[actor])
const formatted='30000000-0000-0000-0000-000000000098'
await db.query(`INSERT INTO or_orders(id,bill_no,status,admin_user,total_amount,billing_details) VALUES($1,'FORMATTED-TAX','ตรวจสอบแล้ว','seller',580,$2)`,[formatted,{...identity,tax_id:'0 1255 67024 62 1'}])
await action(formatted,'invoice','approve')
assert.equal((await db.query('SELECT billing_details FROM or_orders WHERE id=$1',[formatted])).rows[0].billing_details.tax_workflow.invoice.status,'approved');assertions++
await action(formatted,'invoice','reject',{reason:'แก้ชื่อ'})
await uid(sales)
await action(formatted,'invoice','resubmit',{...identity,tax_id:'0-1255-67024-62-1'})
assert.equal((await db.query('SELECT billing_details FROM or_orders WHERE id=$1',[formatted])).rows[0].billing_details.tax_id,'0125567024621');assertions++
await uid(actor)
await action(formatted,'invoice','approve')
for (const tax_id of ['0125567024622','012556702462','012556702462A']) {
 await denied(()=>db.query('SELECT or_tax_validate($1)',[{...identity,tax_id}]),/เลขตรวจสอบ|13 หลัก/)
}
assert.equal((await db.query('SELECT count(*) n FROM or_tax_audit WHERE order_id=$1',[formatted])).rows[0].n,4);assertions++

// Combining the Marketplace review lock with both production RPCs blocked SP orders.
const baseline = readFileSync('supabase/migrations/20261104140132_production_baseline.sql','utf8')
await db.exec(`
  ALTER TABLE or_orders ADD source_marketplace_order_id uuid, ADD updated_at timestamptz, ADD customer_name text;
  CREATE TABLE mp_orders(id uuid PRIMARY KEY,billed_order_id uuid);
  CREATE TABLE or_order_items(order_id uuid, quantity integer);
`)
await db.exec(readFileSync('supabase/migrations/20261105090000_fix_marketplace_generated_receivable_guards.sql','utf8'))
for (const name of ['or_apply_payment_review_status','guard_marketplace_order_item']) {
  const start = baseline.indexOf(`CREATE FUNCTION public.${name}(`)
  await db.exec(baseline.slice(start,baseline.indexOf('END $$;',start)+7))
}
const marketplace = '30000000-0000-0000-0000-000000000097'
await db.query(`INSERT INTO or_orders(id,bill_no,status,source_marketplace_order_id,customer_name,admin_user,total_amount,billing_details)
  VALUES($1,'SP-TEST','รอตรวจคำสั่งซื้อ',$2,'ลูกค้าทดสอบ','seller',1070,$3)`,[marketplace,head,identity])
await db.query('INSERT INTO mp_orders VALUES($1,$2)',[head,marketplace])
await db.query('INSERT INTO or_order_items VALUES($1,4)',[marketplace])
await db.exec(`
  CREATE TRIGGER trg_guard_marketplace_review_order BEFORE DELETE OR UPDATE ON or_orders
    FOR EACH ROW EXECUTE FUNCTION public.guard_marketplace_review_order();
  CREATE TRIGGER trg_guard_marketplace_order_item BEFORE INSERT OR DELETE OR UPDATE ON or_order_items
    FOR EACH ROW EXECUTE FUNCTION public.guard_marketplace_order_item();
  GRANT USAGE ON SCHEMA auth TO authenticated;
  GRANT SELECT, UPDATE, DELETE ON or_orders TO authenticated;
  GRANT SELECT ON mp_orders TO authenticated;
  GRANT SELECT, UPDATE ON or_order_items TO authenticated;
`)
const reviewOrder = () => db.query(`SELECT or_apply_payment_review_status($1,'ใบสั่งงาน','order_review') AS status`,[marketplace])
const reviewLock = /บิล Marketplace อยู่ระหว่างรอตรวจคำสั่งซื้อ/
await db.exec('SET ROLE authenticated')
await denied(()=>action(marketplace,'invoice','approve'),reviewLock)
await denied(reviewOrder,/รอบัญชีอนุมัติใบกำกับภาษี/)
await db.exec('RESET ROLE')
await db.exec(readFileSync('supabase/migrations/20261208100000_allow_marketplace_tax_invoice_approval.sql','utf8'))

const approvalPatch = {tax_workflow:{invoice:{status:'approved',by:actor}}}
const updateDetails = patch => db.query('UPDATE or_orders SET billing_details=billing_details||$1 WHERE id=$2',[patch,marketplace])
await db.exec("SET ROLE authenticated; SELECT set_config('app.tax_write','yes',false)")
await denied(()=>updateDetails(approvalPatch),reviewLock)
await db.exec('RESET ROLE')
await denied(()=>updateDetails({...approvalPatch,tax_customer_name:'ชื่อที่แก้'}),reviewLock)
await denied(()=>updateDetails({tax_workflow:{...approvalPatch.tax_workflow,withholding:{status:'approved'}}}),reviewLock)
await denied(()=>db.query('UPDATE or_orders SET total_amount=1,billing_details=billing_details||$1 WHERE id=$2',[approvalPatch,marketplace]),reviewLock)
await denied(()=>db.query("UPDATE or_orders SET status='ใบสั่งงาน',billing_details=billing_details||$1 WHERE id=$2",[approvalPatch,marketplace]),reviewLock)
await db.exec("SELECT set_config('app.tax_write','',false); SET ROLE authenticated")

await uid(sales)
await denied(()=>action(marketplace,'invoice','approve'),/ไม่มีสิทธิ์เมนู|เฉพาะบัญชี/)
await uid(actor)
await denied(()=>action(marketplace,'invoice','approve',{expected_total:1000}),/ข้อมูลเปลี่ยนแล้ว/)
await action(marketplace,'invoice','approve',{reason:'ตรวจแล้ว'})
const approved = (await db.query(`SELECT status, customer_name, billing_details, receivable_amount
  FROM or_orders WHERE id=$1`,[marketplace])).rows[0]
const {tax_workflow,...remainingDetails} = approved.billing_details
assert.equal(tax_workflow.invoice.status,'approved')
assert.equal(tax_workflow.invoice.by,actor)
assert.deepEqual(remainingDetails,identity)
assert.equal(approved.status,'รอตรวจคำสั่งซื้อ')
assert.equal(approved.receivable_amount,'1070.00')
assertions+=5

await denied(()=>action(marketplace,'invoice','approve'),/สถานะคำขอไม่รองรับ/)
await denied(()=>db.query('UPDATE or_orders SET total_amount=1 WHERE id=$1',[marketplace]),reviewLock)
await denied(()=>db.query("UPDATE or_orders SET customer_name='ชื่อที่แก้' WHERE id=$1",[marketplace]),reviewLock)
await denied(()=>updateDetails({tax_customer_address:'ที่อยู่ที่แก้'}),reviewLock)
await denied(()=>db.query('UPDATE or_order_items SET quantity=1 WHERE order_id=$1',[marketplace]),reviewLock)
await denied(()=>db.query('UPDATE or_orders SET source_marketplace_order_id=null WHERE id=$1',[marketplace]),/ไม่สามารถเปลี่ยนที่มา/)
await denied(()=>db.query('DELETE FROM or_orders WHERE id=$1',[marketplace]),reviewLock)
assert.equal((await reviewOrder()).rows[0].status,'ใบสั่งงาน');assertions++
await db.exec('RESET ROLE')
const audit = (await db.query('SELECT kind,action,reason,actor_id FROM or_tax_audit WHERE order_id=$1',[marketplace])).rows
assert.deepEqual(audit,[{kind:'invoice',action:'approve',reason:'ตรวจแล้ว',actor_id:actor}]);assertions++

// A replacement order used to copy the source request and appear as a second bill to issue.
const normalizeClaimStart = baseline.indexOf('CREATE FUNCTION public.normalize_claim_billing_details(')
await db.exec(baseline.slice(normalizeClaimStart,baseline.indexOf('$$;',baseline.indexOf('END;',normalizeClaimStart))+3))
await db.exec(`CREATE TABLE or_claim_requests(
  id uuid DEFAULT gen_random_uuid(), created_at timestamptz DEFAULT now(), created_claim_order_id uuid,
  ref_order_id uuid, proposed_snapshot jsonb
)`)
const claim = '40000000-0000-0000-0000-000000000001'
const issuedClaim = '40000000-0000-0000-0000-000000000002'
const paidClaim = '40000000-0000-0000-0000-000000000003'
const newClaim = '40000000-0000-0000-0000-000000000004'
const newPaidClaim = '40000000-0000-0000-0000-000000000005'
const addOrder = (id,billNo,total,details) => db.query(`
  INSERT INTO or_orders(id,bill_no,status,admin_user,total_amount,billing_details)
  VALUES($1,$2,'ตรวจสอบแล้ว','seller',$3,$4)`,[id,billNo,total,details])
const shipping = {mobile_phone:'0800000000',address_line:'ที่อยู่สำหรับจัดส่ง'}
const inherited = {...identity,...shipping,tax_requested_at:'2026-12-01T08:00:00Z'}
const addClaimSource = id => db.query(`INSERT INTO or_claim_requests (created_claim_order_id,ref_order_id,proposed_snapshot)
  VALUES($1,$2,$3)`,[id,ids[1],{order:{billing_details:inherited}}])
await addOrder(claim,'REQ-COPIED-TAX',0,inherited)
await addOrder(issuedClaim,'REQ-TAX-REGISTER',1070,inherited)
await addOrder(paidClaim,'REQ-PAID-TAX',1070,{...identity,tax_requested_at:'2026-12-02T08:00:00Z'})
for (const id of [claim,issuedClaim,paidClaim]) await addClaimSource(id)
await action(claim,'invoice','approve')
await action(issuedClaim,'invoice','approve')
await issue(issuedClaim)
// Simulate an older registered invoice with stale JSON status/flags.
await db.exec("SELECT set_config('app.tax_write','yes',false)")
await db.query(`UPDATE or_orders SET billing_details = billing_details - ARRAY['request_tax_invoice','account_confirmed_tax','tax_workflow'] WHERE id=$1`,[issuedClaim])
await db.exec("SELECT set_config('app.tax_write','',false)")
const findTaxQueue = async (state, billNo) => (await db.query(`SELECT or_tax_queue('invoice',$1,$2,0) result`,[state,billNo])).rows[0].result
assert.equal((await findTaxQueue('approved','REQ-COPIED-TAX')).total,1);assertions++
await db.exec(readFileSync('supabase/migrations/20261212100000_prevent_duplicate_tax_invoice_requests.sql','utf8'))
const detailsFor = async id => (await db.query('SELECT billing_details FROM or_orders WHERE id=$1',[id])).rows[0].billing_details
assert.deepEqual(await detailsFor(claim),shipping)
assert.equal((await findTaxQueue('approved','REQ-COPIED-TAX')).total,0)
assert.equal((await findTaxQueue('pending','REQ-COPIED-TAX')).total,0)
assert.equal((await findTaxQueue('issued','REQ-TAX-REGISTER')).total,1)
assert.equal((await findTaxQueue('approved','REQ-TAX-REGISTER')).total,0)
assert.equal((await findTaxQueue('pending','REQ-TAX-REGISTER')).total,0)
assert.equal((await findTaxQueue('pending','REQ-PAID-TAX')).total,1)
assertions+=7
await addOrder(newClaim,'REQ-NEW-TAX',0,[inherited,{withholding_requested:true}])
assert.deepEqual(await detailsFor(newClaim),shipping);assertions++

const patchTaxDetails = (id,patch) => db.query(`UPDATE or_orders SET billing_details=coalesce(billing_details,'{}')||$2 WHERE id=$1`,[id,patch])
const duplicateRequest = /ขอได้เพียงครั้งเดียว/
await denied(()=>patchTaxDetails(claim,identity),/บิลเคลมที่ไม่มียอดเรียกเก็บ/)
await addOrder(newPaidClaim,'REQ-FIRST-TAX',1070,inherited)
assert.deepEqual(await detailsFor(newPaidClaim),shipping);assertions++
await patchTaxDetails(newPaidClaim,{...identity,tax_requested_at:'2026-12-12T08:00:00Z',tax_requested_by:sales})
await denied(()=>patchTaxDetails(newPaidClaim,{...identity,tax_requested_at:'2026-12-12T08:00:01Z'}),duplicateRequest)
assert.equal((await findTaxQueue('pending','REQ-FIRST-TAX')).total,1);assertions++
await denied(()=>patchTaxDetails(issuedClaim,identity),duplicateRequest)
await denied(()=>patchTaxDetails(paidClaim,{request_tax_invoice:false}),duplicateRequest)
await denied(()=>patchTaxDetails(paidClaim,{tax_requested_at:'2026-12-03T08:00:00Z'}),duplicateRequest)
await denied(()=>patchTaxDetails(paidClaim,{tax_customer_name:'ส่งใหม่'}),/แก้ไขคำขอที่บัญชีส่งกลับ/)
await action(paidClaim,'invoice','reject',{reason:'แก้ชื่อ'})
await uid(sales)
await action(paidClaim,'invoice','resubmit',{...identity,tax_customer_name:'ชื่อหลังแก้'})
await uid(actor)
assert.equal((await findTaxQueue('pending','REQ-PAID-TAX')).total,1)
assert.equal((await detailsFor(paidClaim)).tax_requested_at,'2026-12-02T08:00:00Z')
assertions+=2
await action(paidClaim,'invoice','approve')
await issue(paidClaim,{...snapshot,customerName:'ชื่อหลังแก้'})
assert.equal((await findTaxQueue('issued','REQ-PAID-TAX')).total,1)
assert.equal((await findTaxQueue('approved','REQ-PAID-TAX')).total,0)
assertions+=2

console.log(`PASS: ${assertions} PostgreSQL workflow/payment assertions; no external database used`)
await db.close()
