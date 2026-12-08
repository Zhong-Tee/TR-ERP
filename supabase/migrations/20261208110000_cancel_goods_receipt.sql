BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.inv_gr
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_by uuid,
  ADD COLUMN IF NOT EXISTS cancellation_reason text,
  ADD COLUMN IF NOT EXISTS cancelled_with_po boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.guard_goods_receipt_cancellation()
RETURNS trigger LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    RAISE EXCEPTION 'ต้องยกเลิกผ่านขั้นตอนยกเลิกใบรับสินค้า';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER guard_goods_receipt_cancellation BEFORE UPDATE ON public.inv_gr
FOR EACH ROW WHEN (OLD.status = 'cancelled' OR NEW.status = 'cancelled')
EXECUTE FUNCTION public.guard_goods_receipt_cancellation();

ALTER TABLE public.inv_stock_lots ADD COLUMN IF NOT EXISTS gr_lot_was_reduced boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.mark_gr_lot_reduced()
RETURNS trigger LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  NEW.gr_lot_was_reduced := true;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER mark_gr_lot_reduced BEFORE UPDATE OF qty_remaining ON public.inv_stock_lots
FOR EACH ROW WHEN (OLD.ref_type = 'inv_gr' AND NEW.qty_remaining < OLD.qty_remaining)
EXECUTE FUNCTION public.mark_gr_lot_reduced();

CREATE OR REPLACE FUNCTION public.rpc_cancel_goods_receipt(p_gr_id uuid, p_cancel_po boolean, p_reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_role text;
  v_po_id uuid;
  v_po public.inv_po%ROWTYPE;
  v_gr public.inv_gr%ROWTYPE;
  v_line record;
  v_on_hand numeric;
  v_reserved numeric;
  v_next_status text;
BEGIN
  SELECT role INTO v_role FROM public.us_users WHERE id = v_user AND is_active IS TRUE;
  IF v_role IS NULL OR v_role NOT IN ('superadmin', 'admin', 'account', 'manager', 'store') THEN
    RAISE EXCEPTION 'ไม่มีสิทธิ์ยกเลิกใบรับสินค้า';
  END IF;
  IF p_cancel_po IS NULL OR (p_cancel_po AND v_role = 'store') THEN
    RAISE EXCEPTION 'ไม่มีสิทธิ์ยกเลิกใบสั่งซื้อ';
  END IF;
  IF p_reason IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'กรุณาระบุเหตุผลการยกเลิกไม่เกิน 500 ตัวอักษร';
  END IF;

  -- Receipt creation and receiving-case actions also serialize on the PO.
  SELECT po_id INTO v_po_id FROM public.inv_gr WHERE id = p_gr_id;
  SELECT * INTO v_po FROM public.inv_po WHERE id = v_po_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ไม่พบใบสั่งซื้อของใบรับนี้'; END IF;
  SELECT * INTO v_gr FROM public.inv_gr WHERE id = p_gr_id AND po_id = v_po_id FOR UPDATE;
  IF NOT FOUND OR v_gr.status IS NULL OR v_gr.status NOT IN ('received', 'partial') THEN
    RAISE EXCEPTION 'ใบรับนี้ไม่อยู่ในสถานะที่ยกเลิกได้';
  END IF;
  IF v_po.status IS NULL OR v_po.status NOT IN ('ordered', 'partial', 'received') THEN
    RAISE EXCEPTION 'ใบสั่งซื้อไม่อยู่ในสถานะที่ยกเลิกใบรับได้';
  END IF;
  IF p_cancel_po AND EXISTS (
    SELECT 1 FROM public.inv_gr WHERE po_id = v_po_id AND id <> p_gr_id AND status IS DISTINCT FROM 'cancelled'
  ) THEN
    RAISE EXCEPTION 'ยกเลิก PO พร้อมใบรับนี้ไม่ได้ เพราะยังมีใบรับอื่นใน PO';
  END IF;
  IF EXISTS (SELECT 1 FROM public.inv_receiving_cases WHERE po_id = v_po_id)
     OR EXISTS (SELECT 1 FROM public.inv_po_cost_corrections WHERE po_id = v_po_id)
     OR EXISTS (SELECT 1 FROM public.inv_po_items WHERE po_id = v_po_id AND coalesce(resolution_qty, 0) <> 0) THEN
    RAISE EXCEPTION 'PO มีประวัติจัดการยอดค้างรับหรือแก้ต้นทุน กรุณาให้ฝ่ายจัดซื้อและบัญชีตรวจสอบ';
  END IF;

  PERFORM 1 FROM public.inv_po_items WHERE po_id = v_po_id ORDER BY product_id, id FOR UPDATE;
  PERFORM 1 FROM public.inv_gr_items WHERE gr_id = p_gr_id ORDER BY product_id, id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM public.inv_gr_items WHERE gr_id = p_gr_id)
     OR EXISTS (
       SELECT 1 FROM public.inv_gr_items gi
       LEFT JOIN public.inv_po_items pi ON pi.po_id = v_po_id AND pi.product_id = gi.product_id
       WHERE gi.gr_id = p_gr_id GROUP BY gi.id, gi.qty_received
       HAVING count(pi.id) <> 1 OR min(coalesce(pi.qty_received_total, 0)) < gi.qty_received OR gi.qty_received < 0
     )
     OR EXISTS (SELECT 1 FROM public.inv_gr_items WHERE gr_id = p_gr_id GROUP BY product_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'ยอดรับในใบสั่งซื้อไม่ตรงกับใบรับ กรุณาตรวจสอบข้อมูล';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.inv_stock_movements
    WHERE ref_type = 'inv_gr' AND ref_id = p_gr_id AND movement_type <> 'gr'
  ) THEN
    RAISE EXCEPTION 'ใบรับนี้มีรายการสต็อกต่อเนื่อง เช่น การแปรรูป จึงยกเลิกไม่ได้';
  END IF;

  -- Lock balances before lots, as the stock deduction paths do. Check the
  -- consumption ledger as well as remaining quantity, including restored lots.
  PERFORM 1 FROM public.inv_stock_balances b
  JOIN public.inv_gr_items gi ON gi.product_id = b.product_id
  WHERE gi.gr_id = p_gr_id AND gi.qty_received > 0 ORDER BY b.product_id FOR UPDATE OF b;
  PERFORM 1 FROM public.inv_stock_lots
  WHERE ref_type = 'inv_gr' AND ref_id = p_gr_id ORDER BY product_id, id FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM public.inv_stock_lots l
    WHERE l.ref_type = 'inv_gr' AND l.ref_id = p_gr_id AND (
      l.gr_lot_was_reduced OR l.qty_remaining <> l.qty_initial OR l.is_safety_stock IS TRUE
      OR EXISTS (SELECT 1 FROM public.inv_lot_consumptions c WHERE c.lot_id = l.id)
    )
  ) THEN
    RAISE EXCEPTION 'ยกเลิกไม่ได้ เพราะล็อตจากใบรับนี้ถูกเบิก ตัดสต็อก หรือย้ายเข้าสำรองแล้ว';
  END IF;

  -- Legacy WMS repair could remove a consumption row as it restored the lot.
  -- Require review when a prior repair may have restored a lot from this GR.
  IF EXISTS (
    SELECT 1 FROM public.inv_stock_lots l
    JOIN public.wms_stock_repair_audit a ON a.product_id = l.product_id AND a.created_at >= l.created_at
    JOIN public.wms_orders w ON w.source_order_item_id = a.order_item_id
    JOIN public.inv_stock_movements m ON m.ref_type = 'wms_orders' AND m.ref_id = w.id
      AND m.product_id = l.product_id AND m.movement_type = 'pick'
      AND m.created_at BETWEEN l.created_at AND a.created_at
    WHERE l.ref_type = 'inv_gr' AND l.ref_id = p_gr_id
  ) THEN
    RAISE EXCEPTION 'พบประวัติคืนยอดตัดสต็อก WMS ของสินค้าจากใบรับนี้ กรุณาให้ฝ่ายคลังตรวจสอบ';
  END IF;

  IF EXISTS (
    WITH receipt AS (
      SELECT product_id, qty_received AS qty FROM public.inv_gr_items WHERE gr_id = p_gr_id AND qty_received > 0
    ), lots AS (
      SELECT product_id, sum(qty_initial) AS qty FROM public.inv_stock_lots
      WHERE ref_type = 'inv_gr' AND ref_id = p_gr_id GROUP BY product_id
    ), movements AS (
      SELECT product_id, sum(qty) AS qty, bool_and(qty > 0 AND unit_cost IS NOT NULL AND total_cost IS NOT NULL) AS valid
      FROM public.inv_stock_movements WHERE ref_type = 'inv_gr' AND ref_id = p_gr_id GROUP BY product_id
    )
    SELECT 1 FROM receipt r FULL JOIN lots l USING (product_id) FULL JOIN movements m USING (product_id)
    WHERE r.qty IS DISTINCT FROM l.qty OR r.qty IS DISTINCT FROM m.qty OR m.valid IS DISTINCT FROM true
  ) THEN
    RAISE EXCEPTION 'ล็อตหรือรายการสต็อกไม่ตรงกับใบรับ กรุณาตรวจสอบข้อมูล';
  END IF;

  FOR v_line IN
    SELECT product_id, qty_received FROM public.inv_gr_items WHERE gr_id = p_gr_id AND qty_received > 0 ORDER BY product_id
  LOOP
    SELECT coalesce(on_hand, 0), coalesce(reserved, 0) INTO v_on_hand, v_reserved
    FROM public.inv_stock_balances WHERE product_id = v_line.product_id;
    IF NOT FOUND OR v_on_hand - v_line.qty_received < greatest(v_reserved, 0) THEN
      RAISE EXCEPTION 'ยกเลิกไม่ได้ เพราะสต็อกหลังยกเลิกไม่พอกับยอดจอง';
    END IF;

    UPDATE public.inv_stock_lots SET qty_remaining = 0
    WHERE ref_type = 'inv_gr' AND ref_id = p_gr_id AND product_id = v_line.product_id;
    UPDATE public.inv_stock_balances SET on_hand = on_hand - v_line.qty_received
    WHERE product_id = v_line.product_id;
    INSERT INTO public.inv_stock_movements (product_id, movement_type, qty, ref_type, ref_id, note, created_by, unit_cost, total_cost)
    SELECT product_id, 'gr', -qty, 'inv_gr', p_gr_id,
           'ยกเลิก GR ' || v_gr.gr_no || ': ' || btrim(p_reason), v_user, unit_cost, -total_cost
    FROM public.inv_stock_movements
    WHERE ref_type = 'inv_gr' AND ref_id = p_gr_id AND product_id = v_line.product_id AND qty > 0;
    PERFORM public.fn_recalc_product_landed_cost(v_line.product_id);
  END LOOP;

  UPDATE public.inv_po_items pi SET qty_received_total = coalesce(pi.qty_received_total, 0) - gi.qty_received
  FROM public.inv_gr_items gi WHERE gi.gr_id = p_gr_id AND pi.po_id = v_po_id AND gi.product_id = pi.product_id;

  IF p_cancel_po AND EXISTS (SELECT 1 FROM public.inv_po_items WHERE po_id = v_po_id AND coalesce(qty_received_total, 0) <> 0) THEN
    RAISE EXCEPTION 'ยกเลิก PO ไม่ได้ เพราะยังมียอดรับสินค้าอยู่';
  END IF;
  v_next_status := CASE
    WHEN p_cancel_po THEN 'cancelled'
    WHEN NOT EXISTS (SELECT 1 FROM public.inv_po_items WHERE po_id = v_po_id AND coalesce(qty_received_total, 0) < qty) THEN 'received'
    WHEN EXISTS (SELECT 1 FROM public.inv_po_items WHERE po_id = v_po_id AND qty_received_total > 0) THEN 'partial'
    ELSE 'ordered'
  END;

  UPDATE public.inv_gr
  SET status = 'cancelled', cancelled_at = now(), cancelled_by = v_user,
      cancellation_reason = btrim(p_reason), cancelled_with_po = p_cancel_po
  WHERE id = p_gr_id;
  UPDATE public.inv_po SET status = v_next_status WHERE id = v_po_id;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_cancel_goods_receipt(uuid, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_cancel_goods_receipt(uuid, boolean, text) TO authenticated;

-- Signed GR movements are already included in purchase and inventory reports.
-- A reversal must never trigger another automatic RM-to-FG conversion.
CREATE OR REPLACE TRIGGER trg_auto_convert_rm_to_fg_on_movement
AFTER INSERT ON public.inv_stock_movements
FOR EACH ROW WHEN (NEW.movement_type <> 'gr' OR NEW.qty > 0)
EXECUTE FUNCTION public.fn_auto_convert_rm_to_fg_on_movement();


-- Exclude reversed receipts from subsequent PO costing and lot valuation.
CREATE OR REPLACE FUNCTION public.fn_get_latest_gr_lot_cost(p_product_id uuid) RETURNS numeric
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE
  v_cost NUMERIC;
BEGIN
  SELECT l.unit_cost
  INTO v_cost
  FROM inv_stock_lots l
  WHERE l.product_id = p_product_id
    AND l.ref_type IN ('inv_gr', 'initial_import')
    AND NOT EXISTS (
      SELECT 1 FROM public.inv_gr g
      WHERE l.ref_type = 'inv_gr' AND g.id = l.ref_id AND g.status = 'cancelled'
    )
  ORDER BY l.created_at DESC, l.id DESC
  LIMIT 1;

  IF v_cost IS NULL THEN
    SELECT COALESCE(p.landed_cost, p.unit_cost, 0)
    INTO v_cost
    FROM pr_products p
    WHERE p.id = p_product_id;
  END IF;

  RETURN COALESCE(v_cost, 0);
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_update_product_landed_costs(p_po_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE
  v_total_received_qty NUMERIC;
  v_intl_thb      NUMERIC;
  v_intl_cpp      NUMERIC;
  v_gr_rec        RECORD;
  v_dom_cpp       NUMERIC;
  v_gr_total_recv NUMERIC;
  v_lot_rec       RECORD;
  v_unit_price    NUMERIC;
BEGIN
  SELECT COALESCE(SUM(gi.qty_received), 0)
  INTO v_total_received_qty
  FROM inv_gr_items gi
  JOIN inv_gr g ON g.id = gi.gr_id
  WHERE g.po_id = p_po_id AND g.status IS DISTINCT FROM 'cancelled';

  IF v_total_received_qty = 0 THEN RETURN; END IF;

  SELECT COALESCE(intl_shipping_cost_thb, 0) INTO v_intl_thb FROM inv_po WHERE id = p_po_id;
  v_intl_cpp := v_intl_thb / v_total_received_qty;

  FOR v_gr_rec IN
    SELECT gr.id AS gr_id, COALESCE(gr.dom_shipping_cost, 0) AS dom_cost
    FROM inv_gr gr WHERE gr.po_id = p_po_id AND gr.status IS DISTINCT FROM 'cancelled'
  LOOP
    SELECT COALESCE(SUM(qty_received), 0) INTO v_gr_total_recv
    FROM inv_gr_items WHERE gr_id = v_gr_rec.gr_id;

    v_dom_cpp := CASE WHEN v_gr_total_recv > 0 THEN v_gr_rec.dom_cost / v_gr_total_recv ELSE 0 END;

    FOR v_lot_rec IN
      SELECT sl.id AS lot_id, sl.product_id
      FROM inv_stock_lots sl
      WHERE sl.ref_type = 'inv_gr' AND sl.ref_id = v_gr_rec.gr_id
    LOOP
      SELECT COALESCE(unit_price, 0) INTO v_unit_price
      FROM inv_po_items
      WHERE po_id = p_po_id AND product_id = v_lot_rec.product_id
      LIMIT 1;

      UPDATE inv_stock_lots
      SET unit_cost = v_unit_price + v_intl_cpp + v_dom_cpp
      WHERE id = v_lot_rec.lot_id;
    END LOOP;
  END LOOP;

  FOR v_lot_rec IN
    SELECT DISTINCT product_id FROM inv_po_items WHERE po_id = p_po_id
  LOOP
    PERFORM fn_recalc_product_landed_cost(v_lot_rec.product_id);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_correct_po_unit_costs(p_po_id uuid, p_reason text, p_items jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_role text;
  v_po public.inv_po%ROWTYPE;
  v_item jsonb;
  v_po_item public.inv_po_items%ROWTYPE;
  v_product record;
  v_correction_id uuid;
  v_correction_no text;
  v_new_price numeric;
  v_old_price numeric;
  v_price_delta numeric;
  v_qty_received numeric;
  v_qty_remaining numeric;
  v_qty_consumed numeric;
  v_inventory_delta numeric;
  v_consumed_delta numeric;
  v_total_inventory_delta numeric := 0;
  v_total_consumed_delta numeric := 0;
  v_new_total numeric;
  v_new_grand_total numeric;
  v_changed_count integer := 0;
  v_seen_item_ids uuid[] := ARRAY[]::uuid[];
  v_impacts jsonb := '[]'::jsonb;
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    SELECT u.role INTO v_role
    FROM public.us_users u
    WHERE u.id = v_uid AND u.is_active IS TRUE;

    IF v_role IS DISTINCT FROM 'superadmin' THEN
      RAISE EXCEPTION 'Only an active superadmin can correct a historical PO cost';
    END IF;
  END IF;

  IF p_reason IS NULL OR char_length(btrim(p_reason)) < 5 THEN
    RAISE EXCEPTION 'A correction reason of at least 5 characters is required';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'At least one PO item is required';
  END IF;

  SELECT * INTO v_po FROM public.inv_po WHERE id = p_po_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PO not found'; END IF;
  IF v_po.status NOT IN ('open', 'ordered', 'partial', 'received', 'closed') THEN
    RAISE EXCEPTION 'PO status % cannot be cost-corrected', v_po.status;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.inv_po_items
    WHERE po_id = p_po_id
    GROUP BY product_id HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'This PO contains duplicate product rows and requires data review before cost correction';
  END IF;

  INSERT INTO public.inv_po_cost_corrections (
    po_id, po_no_snapshot, reason, old_total_amount, new_total_amount,
    old_grand_total, new_grand_total, corrected_by
  ) VALUES (
    v_po.id, v_po.po_no, btrim(p_reason), COALESCE(v_po.total_amount, 0), COALESCE(v_po.total_amount, 0),
    COALESCE(v_po.grand_total, 0), COALESCE(v_po.grand_total, 0), v_uid
  ) RETURNING id, correction_no INTO v_correction_id, v_correction_no;

  PERFORM set_config('app.allow_historical_po_cost_correction', 'on', true);

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
  LOOP
    IF NULLIF(v_item->>'item_id', '') IS NULL OR NULLIF(v_item->>'new_unit_price', '') IS NULL THEN
      RAISE EXCEPTION 'Every correction item requires item_id and new_unit_price';
    END IF;
    IF (v_item->>'item_id')::uuid = ANY(v_seen_item_ids) THEN
      RAISE EXCEPTION 'Duplicate PO item in correction request';
    END IF;
    v_seen_item_ids := array_append(v_seen_item_ids, (v_item->>'item_id')::uuid);

    v_new_price := (v_item->>'new_unit_price')::numeric;
    IF v_new_price < 0 THEN RAISE EXCEPTION 'Unit price cannot be negative'; END IF;

    SELECT * INTO v_po_item
    FROM public.inv_po_items
    WHERE id = (v_item->>'item_id')::uuid AND po_id = p_po_id
    FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'PO item does not belong to this PO'; END IF;
    v_old_price := COALESCE(v_po_item.unit_price, 0);
    IF v_new_price = v_old_price THEN CONTINUE; END IF;
    v_price_delta := v_new_price - v_old_price;

    SELECT p.product_code, p.product_name
      INTO v_product
    FROM public.pr_products p WHERE p.id = v_po_item.product_id;

    SELECT COALESCE(SUM(gi.qty_received), 0)
      INTO v_qty_received
    FROM public.inv_gr g
    JOIN public.inv_gr_items gi ON gi.gr_id = g.id
    WHERE g.po_id = p_po_id AND g.status IS DISTINCT FROM 'cancelled' AND gi.product_id = v_po_item.product_id;

    SELECT COALESCE(SUM(sl.qty_remaining), 0)
      INTO v_qty_remaining
    FROM public.inv_stock_lots sl
    JOIN public.inv_gr g ON g.id = sl.ref_id AND sl.ref_type = 'inv_gr'
    WHERE g.po_id = p_po_id AND g.status IS DISTINCT FROM 'cancelled' AND sl.product_id = v_po_item.product_id;

    v_qty_consumed := GREATEST(v_qty_received - v_qty_remaining, 0);
    v_inventory_delta := round(v_price_delta * v_qty_remaining, 2);
    v_consumed_delta := round(v_price_delta * v_qty_consumed, 2);

    UPDATE public.inv_po_items
    SET unit_price = v_new_price,
        subtotal = round(COALESCE(qty, 0) * v_new_price, 2)
    WHERE id = v_po_item.id;

    IF v_po.pr_id IS NOT NULL THEN
      UPDATE public.inv_pr_items
      SET estimated_price = v_new_price
      WHERE pr_id = v_po.pr_id AND product_id = v_po_item.product_id;
    END IF;

    -- Shipping is unchanged, so applying only the purchase-price delta preserves
    -- the existing domestic/international shipping portion of each GR lot.
    UPDATE public.inv_stock_lots sl
    SET unit_cost = GREATEST(0, COALESCE(sl.unit_cost, 0) + v_price_delta)
    FROM public.inv_gr g
    WHERE sl.ref_type = 'inv_gr' AND sl.ref_id = g.id
      AND g.po_id = p_po_id AND g.status IS DISTINCT FROM 'cancelled' AND sl.product_id = v_po_item.product_id;

    UPDATE public.inv_stock_movements sm
    SET unit_cost = GREATEST(0, COALESCE(sm.unit_cost, 0) + v_price_delta),
        total_cost = round(ABS(sm.qty) * GREATEST(0, COALESCE(sm.unit_cost, 0) + v_price_delta), 2)
    FROM public.inv_gr g
    WHERE sm.ref_type = 'inv_gr' AND sm.ref_id = g.id
      AND sm.movement_type = 'gr' AND sm.product_id = v_po_item.product_id
      AND g.po_id = p_po_id AND g.status IS DISTINCT FROM 'cancelled';

    PERFORM public.fn_recalc_product_landed_cost(v_po_item.product_id);

    INSERT INTO public.inv_po_cost_correction_items (
      correction_id, po_item_id, product_id, product_code_snapshot, product_name_snapshot,
      old_unit_price, new_unit_price, qty_ordered, qty_received, qty_remaining, qty_consumed,
      inventory_value_delta, consumed_cost_delta
    ) VALUES (
      v_correction_id, v_po_item.id, v_po_item.product_id, v_product.product_code, v_product.product_name,
      v_old_price, v_new_price, COALESCE(v_po_item.qty, 0), v_qty_received, v_qty_remaining, v_qty_consumed,
      v_inventory_delta, v_consumed_delta
    );

    v_changed_count := v_changed_count + 1;
    v_total_inventory_delta := v_total_inventory_delta + v_inventory_delta;
    v_total_consumed_delta := v_total_consumed_delta + v_consumed_delta;
    v_impacts := v_impacts || jsonb_build_array(jsonb_build_object(
      'item_id', v_po_item.id,
      'product_code', v_product.product_code,
      'old_unit_price', v_old_price,
      'new_unit_price', v_new_price,
      'qty_received', v_qty_received,
      'qty_remaining', v_qty_remaining,
      'qty_consumed', v_qty_consumed,
      'inventory_value_delta', v_inventory_delta,
      'consumed_cost_delta', v_consumed_delta
    ));
  END LOOP;

  IF v_changed_count = 0 THEN
    RAISE EXCEPTION 'No unit price was changed';
  END IF;

  SELECT COALESCE(SUM(COALESCE(subtotal, qty * COALESCE(unit_price, 0))), 0)
    INTO v_new_total
  FROM public.inv_po_items WHERE po_id = p_po_id;
  v_new_grand_total := v_new_total + COALESCE(v_po.intl_shipping_cost_thb, 0);

  UPDATE public.inv_po
  SET total_amount = v_new_total, grand_total = v_new_grand_total, updated_at = now()
  WHERE id = p_po_id;

  UPDATE public.inv_po_cost_corrections
  SET new_total_amount = v_new_total,
      new_grand_total = v_new_grand_total,
      inventory_value_delta = v_total_inventory_delta,
      consumed_cost_delta = v_total_consumed_delta
  WHERE id = v_correction_id;

  RETURN jsonb_build_object(
    'success', true,
    'correction_id', v_correction_id,
    'correction_no', v_correction_no,
    'changed_count', v_changed_count,
    'new_total_amount', v_new_total,
    'new_grand_total', v_new_grand_total,
    'inventory_value_delta', v_total_inventory_delta,
    'consumed_cost_delta', v_total_consumed_delta,
    'items', v_impacts
  );
END;
$$;

NOTIFY pgrst, 'reload schema';
COMMIT;
