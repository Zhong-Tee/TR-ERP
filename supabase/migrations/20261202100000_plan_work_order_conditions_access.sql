CREATE OR REPLACE FUNCTION public.or_work_order_refund_blocks(p_order_ids uuid[]) RETURNS TABLE(order_id uuid, bill_no text, reason text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1
    FROM public.us_users
    WHERE id = auth.uid()
      AND role IN ('superadmin', 'admin', 'sales-tr', 'sales-pump', 'account',
                   'qc_order', 'production', 'packing_staff', 'qc_staff')
  ) THEN
    RAISE EXCEPTION 'ไม่มีสิทธิ์';
  END IF;

  RETURN QUERY
  SELECT o.id, o.bill_no, b.reason
  FROM public.or_orders o
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN o.billing_details @> '{"request_tax_invoice":true}'
        AND NOT public.or_tax_approved(o.billing_details, 'invoice')
        THEN 'รอบัญชีอนุมัติใบกำกับภาษี'
      WHEN o.billing_details @> '{"withholding_requested":true}'
        AND NOT public.or_tax_approved(o.billing_details, 'withholding')
        THEN 'รอบัญชีอนุมัติหัก ณ ที่จ่าย'
      ELSE public.or_refund_production_block(o.id, o.receivable_amount)
    END AS reason
  ) b
  WHERE o.id = ANY(p_order_ids) AND b.reason IS NOT NULL;
END $$;
