BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.wh_stock_transfer_items
  ADD COLUMN IF NOT EXISTS source_qty_before numeric(14,2),
  ADD COLUMN IF NOT EXISTS source_qty_after numeric(14,2),
  ADD COLUMN IF NOT EXISTS destination_qty_before numeric(14,2),
  ADD COLUMN IF NOT EXISTS destination_qty_after numeric(14,2);

CREATE OR REPLACE FUNCTION public.fn_post_stock_transfer(p_transfer_id uuid, p_expected jsonb) RETURNS void
LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_transfer public.wh_stock_transfers%ROWTYPE;
  v_item public.wh_stock_transfer_items%ROWTYPE;
  v_source_after numeric;
  v_destination_after numeric;
  v_expected jsonb;
BEGIN
  SELECT * INTO v_transfer FROM public.wh_stock_transfers WHERE id = p_transfer_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ไม่พบใบย้าย'; END IF;
  IF v_transfer.status <> 'draft' THEN RAISE EXCEPTION 'ยืนยันได้เฉพาะใบสถานะร่าง'; END IF;

  IF p_expected IS NOT NULL AND (jsonb_typeof(p_expected) <> 'array' OR
    jsonb_array_length(p_expected) <> (SELECT count(*) FROM public.wh_stock_transfer_items WHERE transfer_id = p_transfer_id)) THEN
    RAISE EXCEPTION 'กรุณาโหลดรายการและยอดก่อนย้ายใหม่';
  END IF;

  -- Lock existing location rows in the same order for transfers in either direction.
  PERFORM 1 FROM public.wh_location_stock stock
  JOIN public.wh_stock_transfer_items item ON item.product_id = stock.product_id AND item.transfer_id = p_transfer_id
  WHERE stock.location_id IN (v_transfer.from_location_id, v_transfer.to_location_id)
  ORDER BY stock.product_id, stock.location_id FOR UPDATE OF stock;

  FOR v_item IN SELECT * FROM public.wh_stock_transfer_items WHERE transfer_id = p_transfer_id ORDER BY product_id
  LOOP
    UPDATE public.wh_location_stock SET qty = qty - v_item.qty, updated_at = now()
    WHERE product_id = v_item.product_id AND location_id = v_transfer.from_location_id AND qty >= v_item.qty
    RETURNING qty INTO v_source_after;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING MESSAGE = 'สินค้าในจุดต้นทางมีไม่เพียงพอ กรุณาโหลดจำนวนล่าสุด', DETAIL = 'stock_transfer_changed';
    END IF;

    INSERT INTO public.wh_location_stock (product_id, location_id, qty)
    VALUES (v_item.product_id, v_transfer.to_location_id, v_item.qty)
    ON CONFLICT (product_id, location_id) DO UPDATE SET qty = public.wh_location_stock.qty + EXCLUDED.qty, updated_at = now()
    RETURNING qty INTO v_destination_after;

    IF p_expected IS NOT NULL THEN
      SELECT value INTO v_expected FROM jsonb_array_elements(p_expected)
      WHERE value->>'product_id' = v_item.product_id::text;
      IF NOT FOUND OR (v_expected->>'qty')::numeric IS DISTINCT FROM v_item.qty
        OR (v_expected->>'source_qty_before')::numeric IS DISTINCT FROM v_source_after + v_item.qty
        OR (v_expected->>'destination_qty_before')::numeric IS DISTINCT FROM v_destination_after - v_item.qty THEN
        RAISE EXCEPTION USING MESSAGE = 'ยอดหรือรายการสินค้าเปลี่ยน กรุณาตรวจยอดล่าสุดก่อนยืนยันอีกครั้ง', DETAIL = 'stock_transfer_changed';
      END IF;
    END IF;

    UPDATE public.wh_stock_transfer_items
    SET source_qty_before = v_source_after + v_item.qty, source_qty_after = v_source_after,
        destination_qty_before = v_destination_after - v_item.qty, destination_qty_after = v_destination_after
    WHERE id = v_item.id;
  END LOOP;

  UPDATE public.wh_stock_transfers SET status = 'posted', posted_by = auth.uid(), posted_at = now()
  WHERE id = p_transfer_id;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_post_stock_transfer(uuid, jsonb) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.rpc_post_stock_transfer(p_transfer_id uuid, p_expected jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  IF NOT public.can_manage_warehouse_locations() THEN RAISE EXCEPTION 'ไม่มีสิทธิ์ยืนยันใบย้าย'; END IF;
  PERFORM public.fn_post_stock_transfer(p_transfer_id, p_expected);
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_post_stock_transfer(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_post_stock_transfer(uuid, jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.rpc_post_stock_transfer(p_transfer_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  PERFORM public.rpc_post_stock_transfer(p_transfer_id, NULL::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_create_stock_transfer(p_from_location_id uuid, p_to_location_id uuid, p_items jsonb, p_note text DEFAULT NULL, p_post boolean DEFAULT true) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_transfer_id uuid;
  v_item jsonb;
  v_qty numeric(14,2);
  v_expected jsonb;
BEGIN
  IF NOT public.can_manage_warehouse_locations() THEN RAISE EXCEPTION 'ไม่มีสิทธิ์สร้างใบย้ายตำแหน่ง'; END IF;
  IF p_from_location_id IS NULL OR p_to_location_id IS NULL OR p_from_location_id = p_to_location_id THEN
    RAISE EXCEPTION 'ต้นทางและปลายทางต้องไม่ซ้ำกัน';
  END IF;
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'กรุณาเพิ่มสินค้าอย่างน้อย 1 รายการ';
  END IF;

  INSERT INTO public.wh_stock_transfers (transfer_no, from_location_id, to_location_id, status, note, created_by)
  VALUES (public.fn_next_stock_transfer_no(), p_from_location_id, p_to_location_id, 'draft', nullif(btrim(p_note), ''), auth.uid())
  RETURNING id INTO v_transfer_id;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
  LOOP
    v_qty := (v_item->>'qty')::numeric;
    IF v_qty IS NULL OR NOT (v_qty > 0 AND v_qty < 'Infinity'::numeric) THEN RAISE EXCEPTION 'จำนวนย้ายต้องมากกว่า 0'; END IF;
    INSERT INTO public.wh_stock_transfer_items (transfer_id, product_id, qty)
    VALUES (v_transfer_id, (v_item->>'product_id')::uuid, v_qty);
  END LOOP;

  IF p_post THEN
    IF EXISTS (SELECT FROM jsonb_array_elements(p_items) item WHERE item ? 'source_qty_before' OR item ? 'destination_qty_before') THEN
      v_expected := p_items;
    END IF;
    PERFORM public.fn_post_stock_transfer(v_transfer_id, v_expected);
  END IF;
  RETURN v_transfer_id;
END;
$$;

NOTIFY pgrst, 'reload schema';
COMMIT;
