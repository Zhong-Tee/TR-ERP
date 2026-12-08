BEGIN;

CREATE OR REPLACE FUNCTION public.guard_marketplace_review_order()
RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE
  old_details jsonb;
  new_details jsonb;
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.source_marketplace_order_id IS NOT NULL AND OLD.status='รอตรวจคำสั่งซื้อ'
       AND EXISTS(SELECT 1 FROM public.mp_orders WHERE billed_order_id=OLD.id) THEN
      RAISE EXCEPTION 'บิล Marketplace อยู่ระหว่างรอตรวจคำสั่งซื้อ ไม่สามารถลบบิลได้';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.source_marketplace_order_id IS NOT NULL THEN
    IF NEW.source_marketplace_order_id IS DISTINCT FROM OLD.source_marketplace_order_id THEN
      RAISE EXCEPTION 'ไม่สามารถเปลี่ยนที่มาของบิล Marketplace';
    END IF;
    IF OLD.status='รอตรวจคำสั่งซื้อ' AND
       (to_jsonb(NEW)-ARRAY['status','updated_at','receivable_amount']) IS DISTINCT FROM
       (to_jsonb(OLD)-ARRAY['status','updated_at','receivable_amount']) THEN
      old_details := OLD.billing_details;
      new_details := NEW.billing_details;

      -- Require the effective role of the SECURITY DEFINER RPC as well as
      -- its tax-write flag. A session setting alone does not authorize approval.
      IF current_setting('app.tax_write', true) = 'yes'
         AND current_user = (
           SELECT pg_get_userbyid(proowner) FROM pg_proc
           WHERE oid='public.or_tax_action(uuid,text,text,jsonb)'::regprocedure
         )
         AND old_details @> '{"request_tax_invoice":true}'
         AND coalesce(old_details #>> '{tax_workflow,invoice,status}','pending') = 'pending'
         AND new_details #>> '{tax_workflow,invoice,status}' = 'approved'
         AND (new_details-'tax_workflow') = (old_details-'tax_workflow')
         AND ((new_details->'tax_workflow')-'invoice') = (coalesce(old_details->'tax_workflow','{}')-'invoice')
         AND (to_jsonb(NEW)-ARRAY['updated_at','receivable_amount','billing_details']) =
             (to_jsonb(OLD)-ARRAY['updated_at','receivable_amount','billing_details']) THEN
        RETURN NEW;
      END IF;

      RAISE EXCEPTION 'บิล Marketplace อยู่ระหว่างรอตรวจคำสั่งซื้อ กรุณาตีกลับก่อนแก้ไขข้อมูล';
    END IF;
  END IF;
  RETURN NEW;
END $$;

COMMIT;
