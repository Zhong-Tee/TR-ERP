CREATE FUNCTION public.rpc_create_sample(
  p_items jsonb, p_sample_label text, p_note text, p_user_id uuid,
  p_receipt_status text, p_seller_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_supplier_name text;
  v_sample jsonb;
BEGIN
  SELECT name INTO v_supplier_name FROM public.pr_sellers WHERE id = p_seller_id AND is_active;
  IF p_seller_id IS NOT NULL AND NOT FOUND THEN
    RAISE EXCEPTION 'กรุณาเลือกผู้ขายที่ยังเปิดใช้งาน';
  END IF;

  v_sample := public.rpc_create_sample(p_items, p_sample_label, p_note, p_user_id, p_receipt_status);
  UPDATE public.inv_samples SET supplier_name = v_supplier_name WHERE id = (v_sample->>'id')::uuid;
  RETURN v_sample;
END;
$$;

CREATE FUNCTION public.rpc_update_sample(
  p_sample_id uuid, p_items jsonb, p_sample_label text, p_note text,
  p_receipt_status text, p_seller_id uuid
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_supplier_name text;
BEGIN
  PERFORM public.rpc_update_sample(p_sample_id, p_items, p_sample_label, p_note, p_receipt_status);

  SELECT name INTO v_supplier_name FROM public.pr_sellers WHERE id = p_seller_id AND is_active;
  IF p_seller_id IS NOT NULL AND NOT FOUND THEN
    RAISE EXCEPTION 'กรุณาเลือกผู้ขายที่ยังเปิดใช้งาน';
  END IF;

  UPDATE public.inv_samples SET supplier_name = v_supplier_name WHERE id = p_sample_id;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_create_sample(jsonb, text, text, uuid, text, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_update_sample(uuid, jsonb, text, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_create_sample(jsonb, text, text, uuid, text, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rpc_update_sample(uuid, jsonb, text, text, text, uuid) TO authenticated, service_role;
