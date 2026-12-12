BEGIN;

CREATE FUNCTION public.or_strip_claim_tax_request(p_details jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
  SELECT public.normalize_claim_billing_details(p_details) - ARRAY[
    'request_tax_invoice','tax_requested_at','tax_requested_by','tax_request_closed','tax_request_closed_reason',
    'tax_workflow','tax_customer_name','tax_customer_address','tax_customer_phone','tax_id','tax_branch','tax_address','tax_items',
    'account_confirmed_tax','account_confirmed_tax_at','account_confirmed_tax_by','erp_tax_invoice_no',
    'withholding_requested','withholding_receipt','withholding_document_no','withholding_issued_at'
  ]
$$;

-- Earlier claim approvals copied billing_details from the sales order. Remove
-- inherited requests while preserving independently requested or issued documents.
SELECT set_config('app.tax_write','yes',true);
WITH inherited AS (
  SELECT DISTINCT ON (r.created_claim_order_id)
    r.created_claim_order_id,
    coalesce(nullif(r.proposed_snapshot #> '{order,billing_details}', 'null'), original.billing_details) AS details
  FROM public.or_claim_requests r
  JOIN public.or_orders original ON original.id=r.ref_order_id
  WHERE r.created_claim_order_id IS NOT NULL
  ORDER BY r.created_claim_order_id, r.created_at, r.id
)
UPDATE public.or_orders claim
SET billing_details=public.or_strip_claim_tax_request(claim.billing_details)
FROM inherited
WHERE claim.id=inherited.created_claim_order_id
  AND upper(claim.bill_no) LIKE 'REQ%'
  AND claim.billing_details @> '{"request_tax_invoice":true}'
  AND inherited.details @> '{"request_tax_invoice":true}'
  AND (claim.billing_details->>'tax_requested_at') IS NOT DISTINCT FROM (inherited.details->>'tax_requested_at')
  AND (claim.billing_details->>'tax_id') IS NOT DISTINCT FROM (inherited.details->>'tax_id')
  AND NOT (claim.billing_details @> '{"account_confirmed_tax":true}')
  AND NOT (claim.billing_details @> '{"tax_request_closed":true}')
  AND nullif(claim.billing_details->>'erp_tax_invoice_no','') IS NULL
  AND nullif(claim.billing_details->'withholding_receipt','null') IS NULL
  AND NOT EXISTS (SELECT 1 FROM public.or_tax_audit a WHERE a.order_id=claim.id AND a.kind='invoice' AND a.action='resubmit')
  AND NOT EXISTS (SELECT 1 FROM public.or_tax_invoices doc WHERE doc.order_id=claim.id);
SELECT set_config('app.tax_write','',true);

CREATE FUNCTION public.or_guard_tax_request_once() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE
  old_details jsonb;
  new_details jsonb := coalesce(NEW.billing_details,'{}');
  new_requested boolean;
BEGIN
  IF TG_OP='INSERT' THEN
    IF upper(NEW.bill_no) LIKE 'REQ%' AND NEW.billing_details IS NOT NULL THEN
      NEW.billing_details := public.or_strip_claim_tax_request(NEW.billing_details);
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.billing_details IS NOT DISTINCT FROM OLD.billing_details THEN RETURN NEW; END IF;
  old_details := coalesce(OLD.billing_details,'{}');
  new_requested := new_details @> '{"request_tax_invoice":true}'
                   OR new_details @> '{"withholding_requested":true}';

  IF old_details @> '{"request_tax_invoice":true}' THEN
    IF NOT (new_details @> '{"request_tax_invoice":true}')
       OR (old_details->'tax_requested_at') IS DISTINCT FROM (new_details->'tax_requested_at')
       OR (old_details->'tax_requested_by') IS DISTINCT FROM (new_details->'tax_requested_by') THEN
      RAISE EXCEPTION 'บิลนี้ส่งคำขอใบกำกับภาษีแล้ว ขอได้เพียงครั้งเดียว';
    END IF;
    IF EXISTS (
      SELECT 1 FROM unnest(ARRAY[
        'tax_customer_name','tax_customer_address','tax_customer_phone','tax_id','tax_branch','tax_address'
      ]) AS field(key)
      WHERE (old_details->field.key) IS DISTINCT FROM (new_details->field.key)
    ) AND NOT coalesce(
      current_setting('app.tax_write',true)='yes' AND current_user=(
        SELECT pg_get_userbyid(proowner) FROM pg_proc
        WHERE oid='public.or_tax_action(uuid,text,text,jsonb)'::regprocedure
      ),false
    ) THEN
      RAISE EXCEPTION 'บิลนี้ส่งคำขอใบกำกับภาษีแล้ว แก้ไขคำขอที่บัญชีส่งกลับได้ในเมนู TAX';
    END IF;
  ELSIF new_requested THEN
    IF old_details @> '{"account_confirmed_tax":true}'
       OR old_details @> '{"tax_request_closed":true}'
       OR nullif(old_details->>'erp_tax_invoice_no','') IS NOT NULL
       OR old_details #>> '{tax_workflow,invoice,status}' IS NOT NULL
       OR old_details->>'tax_requested_at' IS NOT NULL
       OR EXISTS (SELECT 1 FROM public.or_tax_invoices doc WHERE doc.order_id=OLD.id) THEN
      RAISE EXCEPTION 'บิลนี้ส่งคำขอใบกำกับภาษีแล้ว ขอได้เพียงครั้งเดียว';
    END IF;
    IF upper(NEW.bill_no) LIKE 'REQ%' AND coalesce(NEW.total_amount,0)<=0 THEN
      RAISE EXCEPTION 'บิลเคลมที่ไม่มียอดเรียกเก็บไม่สามารถขอใบกำกับภาษีได้';
    END IF;
  END IF;

  IF old_details @> '{"tax_request_closed":true}' AND NOT (new_details @> '{"tax_request_closed":true}') THEN
    RAISE EXCEPTION 'คำขอใบกำกับภาษีปิดแล้ว';
  END IF;

  RETURN NEW;
END
$$;

CREATE TRIGGER zzzz_tax_request_once
BEFORE INSERT OR UPDATE ON public.or_orders
FOR EACH ROW EXECUTE FUNCTION public.or_guard_tax_request_once();

CREATE OR REPLACE FUNCTION public.or_tax_queue(p_mode text,p_state text DEFAULT 'pending',p_search text DEFAULT '',p_offset integer DEFAULT 0)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 WITH search AS (SELECT btrim(coalesce(p_search,'')) term,
   regexp_replace(coalesce(p_search,''),'[[:space:]-]','','g') tax_term),
 actor AS (SELECT * FROM us_users WHERE id=auth.uid()), entries AS (
 SELECT to_jsonb(o)||jsonb_build_object('tax_document',CASE WHEN doc.id IS NOT NULL THEN jsonb_build_object('invoice_no',doc.invoice_no,'flow_account_reference',doc.flow_account_reference) END) order_data,o.id,o.created_at,k.kind,
  CASE WHEN k.kind='invoice' AND invoice_status.issued THEN 'approved'
   ELSE coalesce(o.billing_details->'tax_workflow'->k.kind->>'status','pending') END state,
  k.kind='invoice' AND invoice_status.issued issued,
  o.billing_details->'withholding_receipt' IS NOT NULL received
 FROM or_orders o
 LEFT JOIN or_tax_invoices doc ON doc.order_id=o.id
 CROSS JOIN LATERAL (SELECT doc.id IS NOT NULL OR coalesce(o.billing_details @> '{"account_confirmed_tax":true}',false) AS issued) invoice_status
 CROSS JOIN actor CROSS JOIN search CROSS JOIN (VALUES('invoice'),('withholding')) k(kind)
 WHERE o.status<>'ยกเลิก' AND NOT coalesce((o.billing_details->>'tax_request_closed')::boolean,false)
  AND ((k.kind='invoice' AND (o.billing_details @> '{"request_tax_invoice":true}' OR invoice_status.issued))
    OR (k.kind='withholding' AND o.billing_details @> '{"request_tax_invoice":true,"withholding_requested":true}'))
  AND (p_mode='sales' OR p_mode=k.kind)
  AND (actor.role='superadmin' OR EXISTS(SELECT 1 FROM st_user_menus m WHERE m.role=actor.role AND m.has_access AND m.menu_key=CASE WHEN p_mode='sales' THEN 'orders-tax' WHEN p_mode='invoice' THEN 'account-tax-invoice' ELSE 'account-withholding' END))
  AND (actor.role IN ('superadmin','admin','account') OR actor.role='sales-pump' AND o.admin_user IN (actor.username,actor.email)
    OR actor.role='sales-tr' AND EXISTS(SELECT 1 FROM us_users owner WHERE owner.role='sales-tr' AND o.admin_user IN (owner.username,owner.email)))
  AND (search.term='' OR strpos(lower(o.bill_no),lower(search.term))>0
    OR strpos(lower(coalesce(o.billing_details->>'tax_customer_name','')),lower(search.term))>0
    OR (search.tax_term<>'' AND strpos(
      regexp_replace(coalesce(o.billing_details->>'tax_id',''),'[[:space:]-]','','g'),search.tax_term)>0))
 ), filtered AS (SELECT * FROM entries WHERE CASE WHEN p_state='awaiting_receipt' THEN kind='withholding' AND state='approved' AND NOT received WHEN p_state='received' THEN kind='withholding' AND received WHEN p_state='issued' THEN issued WHEN p_state='approved' THEN state='approved' AND NOT issued ELSE state=p_state END),
 page AS (SELECT * FROM filtered ORDER BY created_at DESC,id,kind LIMIT 50 OFFSET greatest(0,p_offset))
 SELECT jsonb_build_object('rows',coalesce((SELECT jsonb_agg(to_jsonb(page)) FROM page),'[]'),
  'total',(SELECT count(*) FROM filtered),'rejected_total',(SELECT count(*) FROM entries WHERE state='rejected'),
  'counts',jsonb_build_object('pending',(SELECT count(*) FROM entries WHERE state='pending'),'rejected',(SELECT count(*) FROM entries WHERE state='rejected'),
   'approved',(SELECT count(*) FROM entries WHERE state='approved' AND NOT issued),'issued',(SELECT count(*) FROM entries WHERE issued),
   'awaiting_receipt',(SELECT count(*) FROM entries WHERE kind='withholding' AND state='approved' AND NOT received),'received',(SELECT count(*) FROM entries WHERE kind='withholding' AND received)))
$$;

COMMIT;
