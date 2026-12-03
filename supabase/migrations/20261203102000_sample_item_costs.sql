CREATE TABLE public.inv_sample_item_costs (
  sample_item_id uuid PRIMARY KEY REFERENCES public.inv_sample_items(id) ON DELETE CASCADE,
  unit_cost numeric CHECK (unit_cost >= 0 AND unit_cost < 'Infinity'::numeric)
);

ALTER TABLE public.inv_sample_item_costs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.inv_sample_item_costs FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.inv_sample_item_costs TO authenticated, service_role;

CREATE POLICY sample_item_costs_select ON public.inv_sample_item_costs
  FOR SELECT TO authenticated
  USING (public.check_user_role(auth.uid(), ARRAY['superadmin', 'account']));

-- Return only the linked code, including for products that have since been deactivated.
CREATE FUNCTION public.sample_converted_product_code(p_item public.inv_sample_items)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT product.product_code
  FROM public.inv_sample_items AS item
  JOIN public.pr_products AS product ON product.id = item.converted_product_id
  WHERE item.id = p_item.id;
$$;

REVOKE ALL ON FUNCTION public.sample_converted_product_code(public.inv_sample_items) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sample_converted_product_code(public.inv_sample_items) TO authenticated;

CREATE OR REPLACE FUNCTION public.rpc_create_sample(p_items jsonb, p_sample_label text, p_note text DEFAULT NULL::text, p_user_id uuid DEFAULT NULL::uuid, p_receipt_status text DEFAULT 'received'::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_uid UUID := COALESCE(auth.uid(), p_user_id);
  v_sample_id UUID;
  v_sample_no TEXT;
  v_item JSONB;
  v_item_id UUID;
BEGIN
  IF COALESCE(trim(p_sample_label), '') = '' THEN
    RAISE EXCEPTION 'กรุณาระบุชื่อเรียกสินค้า';
  END IF;
  IF p_receipt_status NOT IN ('pending_receipt', 'received') THEN
    RAISE EXCEPTION 'สถานะรับสินค้าไม่ถูกต้อง';
  END IF;

  v_sample_no := 'SMP-' || to_char(NOW(), 'YYYYMMDD') || '-' || lpad(floor(random() * 9000 + 1000)::text, 4, '0');

  INSERT INTO inv_samples (sample_no, status, received_by, received_at, sample_label, note)
  VALUES (
    v_sample_no,
    p_receipt_status,
    CASE WHEN p_receipt_status = 'received' THEN v_uid ELSE NULL END,
    CASE WHEN p_receipt_status = 'received' THEN NOW() ELSE NULL END,
    trim(p_sample_label),
    p_note
  )
  RETURNING id INTO v_sample_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    INSERT INTO inv_sample_items (sample_id, product_name_manual, image_url, qty, note)
    VALUES (
      v_sample_id,
      NULLIF(trim(v_item->>'product_name_manual'), ''),
      NULLIF(trim(v_item->>'image_url'), ''),
      COALESCE((v_item->>'qty')::NUMERIC, 0),
      NULLIF(trim(v_item->>'note'), '')
    ) RETURNING id INTO v_item_id;

    IF v_item ? 'unit_cost' THEN
      IF NOT COALESCE(public.check_user_role(auth.uid(), ARRAY['superadmin', 'account']), false) THEN
        RAISE EXCEPTION 'ไม่มีสิทธิ์บันทึกต้นทุนสินค้าตัวอย่าง' USING ERRCODE = '42501';
      END IF;

      INSERT INTO public.inv_sample_item_costs (sample_item_id, unit_cost)
      VALUES (v_item_id, (v_item->>'unit_cost')::numeric)
      ON CONFLICT (sample_item_id) DO UPDATE SET unit_cost = EXCLUDED.unit_cost;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('id', v_sample_id, 'sample_no', v_sample_no);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_update_sample(p_sample_id uuid, p_items jsonb, p_sample_label text, p_note text DEFAULT NULL::text, p_receipt_status text DEFAULT 'received'::text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_role TEXT;
  v_item JSONB;
  v_item_id UUID;
  v_keep_ids UUID[] := ARRAY[]::UUID[];
  v_current_status TEXT;
BEGIN
  SELECT role INTO v_role FROM public.us_users WHERE id = auth.uid();
  IF v_role IS NULL OR v_role NOT IN ('superadmin', 'admin', 'store', 'account') THEN
    RAISE EXCEPTION 'ไม่มีสิทธิ์แก้ไขสินค้าตัวอย่าง';
  END IF;
  IF COALESCE(trim(p_sample_label), '') = '' OR jsonb_array_length(COALESCE(p_items, '[]'::jsonb)) = 0 THEN
    RAISE EXCEPTION 'ต้องระบุสินค้าอย่างน้อย 1 รายการ';
  END IF;
  IF p_receipt_status NOT IN ('pending_receipt', 'received') THEN
    RAISE EXCEPTION 'สถานะการรับสินค้าไม่ถูกต้อง';
  END IF;

  SELECT status INTO v_current_status FROM public.inv_samples WHERE id = p_sample_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ไม่พบสินค้าตัวอย่าง'; END IF;

  UPDATE public.inv_samples
  SET sample_label = trim(p_sample_label), note = NULLIF(trim(p_note), ''),
      status = CASE WHEN v_current_status IN ('pending_receipt', 'received') THEN p_receipt_status ELSE v_current_status END,
      received_at = CASE WHEN v_current_status IN ('pending_receipt', 'received') AND p_receipt_status = 'received' THEN COALESCE(received_at, now()) WHEN p_receipt_status = 'pending_receipt' THEN NULL ELSE received_at END,
      received_by = CASE WHEN v_current_status IN ('pending_receipt', 'received') AND p_receipt_status = 'received' THEN COALESCE(received_by, auth.uid()) WHEN p_receipt_status = 'pending_receipt' THEN NULL ELSE received_by END
  WHERE id = p_sample_id;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
  LOOP
    v_item_id := NULLIF(v_item->>'id', '')::UUID;
    IF v_item_id IS NULL THEN
      INSERT INTO public.inv_sample_items (sample_id, product_name_manual, image_url, qty, note)
      VALUES (p_sample_id, trim(v_item->>'product_name_manual'), NULLIF(v_item->>'image_url', ''), GREATEST(COALESCE((v_item->>'qty')::NUMERIC, 1), 1), NULLIF(trim(v_item->>'note'), ''))
      RETURNING id INTO v_item_id;
    ELSE
      UPDATE public.inv_sample_items
      SET product_name_manual = trim(v_item->>'product_name_manual'), image_url = NULLIF(v_item->>'image_url', ''), qty = GREATEST(COALESCE((v_item->>'qty')::NUMERIC, 1), 1), note = NULLIF(trim(v_item->>'note'), '')
      WHERE id = v_item_id AND sample_id = p_sample_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'รายการสินค้าไม่ถูกต้อง'; END IF;
    END IF;

    IF v_item ? 'unit_cost' THEN
      IF NOT COALESCE(public.check_user_role(auth.uid(), ARRAY['superadmin', 'account']), false) THEN
        RAISE EXCEPTION 'ไม่มีสิทธิ์บันทึกต้นทุนสินค้าตัวอย่าง' USING ERRCODE = '42501';
      END IF;

      INSERT INTO public.inv_sample_item_costs (sample_item_id, unit_cost)
      VALUES (v_item_id, (v_item->>'unit_cost')::numeric)
      ON CONFLICT (sample_item_id) DO UPDATE SET unit_cost = EXCLUDED.unit_cost;
    END IF;

    v_keep_ids := array_append(v_keep_ids, v_item_id);
  END LOOP;

  DELETE FROM public.inv_sample_items
  WHERE sample_id = p_sample_id AND NOT (id = ANY(v_keep_ids)) AND converted_product_id IS NULL;
END;
$$;
