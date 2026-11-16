-- Exempt WY file imports only; keep manual orders and financial validation unchanged.
BEGIN;
ALTER TABLE public.or_orders ADD COLUMN IF NOT EXISTS wy_imported boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN public.or_orders.wy_imported IS 'Created through Import Order (WY); immutable import provenance for discount approval exemption';

CREATE OR REPLACE FUNCTION public.or_discount_state(p_id uuid, p_header jsonb, p_items jsonb, p_promotions jsonb) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
DECLARE snap jsonb:=public.or_discount_snapshot(p_header,p_items); r public.or_sales_discount_requests;
 d public.or_prebill_documents; required_ boolean; approved_ boolean:=false; auto_ numeric; o public.or_orders; source_ text;
BEGIN
 IF p_id IS NOT NULL THEN SELECT * INTO o FROM public.or_orders WHERE id=p_id; END IF;
 auto_:=public.or_discount_automatic(p_header,p_items,p_promotions);
 required_:=round(coalesce((p_header->>'discount')::numeric,0),2)>0 AND round((p_header->>'discount')::numeric,2)<>auto_;
 IF p_id IS NOT NULL THEN
  SELECT * INTO r FROM public.or_sales_discount_requests WHERE order_id=p_id ORDER BY created_at DESC,id DESC LIMIT 1;
  approved_:=r.status='approved' AND r.snapshot=snap;
  IF approved_ THEN source_:='sale'; END IF;
  IF o.source_prebill_document_id IS NOT NULL THEN
   SELECT * INTO d FROM public.or_prebill_documents WHERE id=o.source_prebill_document_id AND converted_order_id=p_id
    AND status='converted' AND approved_by IS NOT NULL AND approved_at IS NOT NULL AND approved_special_discount IS NOT NULL;
   IF d.id IS NOT NULL AND (d.discount_review_snapshot IS NULL OR d.discount_review_snapshot=public.or_prebill_discount_snapshot(to_jsonb(d),coalesce((SELECT jsonb_agg(to_jsonb(i)) FROM public.or_prebill_items i WHERE document_id=d.id),'[]'))) AND d.approved_special_discount=d.special_discount AND (d.special_discount>0)
    AND snap=public.or_discount_snapshot(jsonb_build_object('price',d.subtotal,'shipping_cost',d.shipping_cost,
      'discount',d.promotion_discount+d.special_discount,'total_amount',d.total_amount,'channel_code',d.channel_code,
      'payment_method',d.payment_method,'fulfillment_method',coalesce(to_jsonb(o)->>'fulfillment_method','shipping')),
      coalesce((SELECT jsonb_agg(to_jsonb(i)) FROM public.or_prebill_items i WHERE document_id=d.id),'[]')) THEN
     approved_:=true; source_:='prebill';
   END IF;
  END IF;
 END IF;
 approved_:=coalesce(approved_,false);
 -- Old unchanged commercial snapshots retain their previous workflow; no historical backfill.
 IF o.automatic_discount_snapshot=snap THEN required_:=false; END IF;
 IF o.id IS NOT NULL AND NOT o.discount_approval_enabled AND snap=public.or_discount_snapshot(to_jsonb(o),public.or_discount_items(o.id)) THEN required_:=false; END IF;
 -- Only WY file imports carry this marker; manual WY bills keep normal approval.
 IF upper(coalesce(p_header->>'channel_code',''))='WY' AND coalesce(o.wy_imported,(p_header->>'wy_imported')::boolean,false) THEN
  required_:=false;
 END IF;
 RETURN jsonb_build_object('required',required_,'approved',approved_,'source',source_,
  'zero_payment',coalesce(approved_ AND (p_header->>'total_amount')::numeric=0,false),
  'status',CASE WHEN r.id IS NULL THEN 'none' WHEN r.snapshot<>snap AND r.status IN ('pending','approved') THEN 'stale' ELSE r.status END,
  'legacy_unchanged',o.id IS NOT NULL AND NOT o.discount_approval_enabled AND snap=public.or_discount_snapshot(to_jsonb(o),public.or_discount_items(o.id)),
  'reason',r.reason,'review_note',r.review_note,'automatic_discount',auto_);
END $$;

CREATE OR REPLACE FUNCTION public.or_guard_sales_discount() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
DECLARE state_ jsonb; role_ text; commercial_change boolean:=false;
BEGIN
 IF TG_OP='UPDATE' AND NEW.wy_imported IS DISTINCT FROM OLD.wy_imported THEN
  RAISE EXCEPTION 'ไม่สามารถเปลี่ยนแหล่งที่มาของบิลนำเข้า WY';
 END IF;
 IF (TG_OP='INSERT' AND NEW.source_prebill_document_id IS NOT NULL) OR
  (TG_OP='UPDATE' AND NEW.source_prebill_document_id IS DISTINCT FROM OLD.source_prebill_document_id) THEN
  IF NEW.source_prebill_document_id IS NULL OR coalesce(current_setting('app.discount_prebill_conversion',true),'')<>NEW.source_prebill_document_id::text THEN
   RAISE EXCEPTION 'เอกสาร QT/PC ต้องเชื่อมผ่านขั้นตอนเปิดบิลเท่านั้น';
  END IF;
 END IF;
 IF TG_OP='INSERT' THEN NEW.automatic_discount_snapshot:=NULL; NEW.discount_approval_enabled:=true;
 ELSE
  NEW.automatic_discount_snapshot:=OLD.automatic_discount_snapshot;
  commercial_change:=public.or_discount_snapshot(to_jsonb(NEW),'[]')<>public.or_discount_snapshot(to_jsonb(OLD),'[]');
  NEW.discount_approval_enabled:=OLD.discount_approval_enabled OR NEW.discount_approval_enabled OR commercial_change;
 END IF;
 NEW.payment_not_required:=false;
 IF NEW.discount_approval_enabled AND NEW.source_marketplace_order_id IS NULL AND (to_jsonb(NEW)->>'web_import_snapshot') IS NULL AND upper(coalesce(NEW.bill_no,'')) NOT LIKE 'REQ%' THEN
  IF NEW.total_amount IS NULL OR NEW.price IS NULL OR NEW.discount IS NULL OR NEW.shipping_cost IS NULL THEN RAISE EXCEPTION 'กรุณาระบุยอดสินค้า ค่าส่ง ส่วนลด และยอดสุทธิ'; END IF;
  IF NEW.total_amount<0 OR NEW.discount<0 THEN RAISE EXCEPTION 'ยอดสุทธิและส่วนลดต้องไม่ติดลบ'; END IF;
  state_:=public.or_discount_state(NEW.id,to_jsonb(NEW),public.or_discount_items(NEW.id),
    coalesce((SELECT jsonb_agg(to_jsonb(p)) FROM public.or_order_promotions p WHERE order_id=NEW.id),'[]'));
  NEW.payment_not_required:=coalesce((state_->>'zero_payment')::boolean,false);
  IF NEW.discount>0 AND NOT (state_->>'required')::boolean AND NEW.status NOT IN ('รอลงข้อมูล','ลงข้อมูลผิด','ตรวจสอบไม่ผ่าน','ตรวจสอบไม่สำเร็จ','ยกเลิก') THEN
   NEW.automatic_discount_snapshot:=public.or_discount_snapshot(to_jsonb(NEW),public.or_discount_items(NEW.id));
  END IF;

  IF NEW.payment_not_required AND NEW.status='ลงข้อมูลเสร็จสิ้น' THEN
   SELECT role INTO role_ FROM public.us_users WHERE NEW.admin_user IN(username,email) ORDER BY (username=NEW.admin_user) DESC NULLS LAST LIMIT 1;
   NEW.status:=CASE WHEN upper(NEW.channel_code)='WY' THEN 'ตรวจสอบแล้ว'
    WHEN role_='sales-tr' AND ((NEW.channel_code='PUMP' AND NEW.requires_confirm_design=false) OR (NEW.channel_code<>'PUMP' AND NOT coalesce(NEW.requires_confirm_design,false))) THEN 'รอตรวจคำสั่งซื้อ'
    WHEN NEW.channel_code='PUMP' AND NEW.requires_confirm_design=false THEN 'ไม่ต้องออกแบบ' ELSE 'ตรวจสอบแล้ว' END;
  END IF;
 END IF;
 RETURN NEW;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
