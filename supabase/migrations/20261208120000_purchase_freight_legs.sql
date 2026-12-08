BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.inv_po ADD COLUMN IF NOT EXISTS inbound_freight_thb numeric(14,2)
  CHECK (inbound_freight_thb >= 0 AND inbound_freight_thb < 'Infinity'::numeric);
GRANT SELECT(inbound_freight_thb) ON public.inv_po TO authenticated;

CREATE TABLE IF NOT EXISTS public.inv_freight_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  po_id uuid NOT NULL REFERENCES public.inv_po(id),
  gr_id uuid REFERENCES public.inv_gr(id),
  changed_at timestamptz NOT NULL DEFAULT now(),
  changed_by uuid NOT NULL,
  reason text NOT NULL,
  before_values jsonb NOT NULL,
  after_values jsonb NOT NULL,
  lot_changes jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS inv_freight_changes_po_idx ON public.inv_freight_changes (po_id, changed_at DESC);
ALTER TABLE public.inv_freight_changes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS freight_audit_read ON public.inv_freight_changes;
CREATE POLICY freight_audit_read ON public.inv_freight_changes FOR SELECT TO authenticated
  USING (public.erp_can_view_cost());
REVOKE ALL ON public.inv_freight_changes FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.inv_freight_changes TO authenticated;

CREATE OR REPLACE FUNCTION public.fn_sync_po_freight_total() RETURNS trigger
LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  IF NEW.total_amount IS NOT NULL THEN
    NEW.grand_total := NEW.total_amount + coalesce(NEW.intl_shipping_cost_thb, 0) + coalesce(NEW.inbound_freight_thb, 0);
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER sync_po_freight_total BEFORE UPDATE OF total_amount, grand_total, intl_shipping_cost_thb, inbound_freight_thb ON public.inv_po
FOR EACH ROW WHEN (OLD.inbound_freight_thb IS NOT NULL OR NEW.inbound_freight_thb IS NOT NULL)
EXECUTE FUNCTION public.fn_sync_po_freight_total();

CREATE OR REPLACE FUNCTION public.fn_guard_purchase_freight() RETURNS trigger
LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  IF current_user IN ('authenticated','anon') THEN RAISE EXCEPTION 'กรุณาบันทึกผ่านหน้าค่าขนส่งเพื่อปรับต้นทุนพร้อมกัน'; END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER guard_po_freight BEFORE UPDATE ON public.inv_po FOR EACH ROW
WHEN ((OLD.intl_shipping_cost, OLD.intl_shipping_currency, OLD.intl_exchange_rate, OLD.intl_shipping_cost_thb, OLD.inbound_freight_thb)
  IS DISTINCT FROM (NEW.intl_shipping_cost, NEW.intl_shipping_currency, NEW.intl_exchange_rate, NEW.intl_shipping_cost_thb, NEW.inbound_freight_thb))
EXECUTE FUNCTION public.fn_guard_purchase_freight();

CREATE OR REPLACE TRIGGER guard_gr_freight BEFORE UPDATE ON public.inv_gr FOR EACH ROW
WHEN ((OLD.dom_shipping_cost, OLD.dom_cost_per_piece) IS DISTINCT FROM (NEW.dom_shipping_cost, NEW.dom_cost_per_piece))
EXECUTE FUNCTION public.fn_guard_purchase_freight();

-- PO-wide legs always use the ordered quantity. Domestic freight belongs to one GR.
CREATE OR REPLACE FUNCTION public.fn_reprice_gr_freight(p_po_id uuid, p_gr_id uuid, p_review boolean) RETURNS jsonb
LANGUAGE plpgsql SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_gr_ids uuid[];
  v_po_rate numeric;
  v_line record;
  v_issued numeric;
  v_new_value numeric;
  v_old_value numeric;
  v_changes jsonb := '[]'::jsonb;
BEGIN
  SELECT coalesce(array_agg(g.id), ARRAY[]::uuid[]) INTO v_gr_ids FROM public.inv_gr g
  WHERE g.po_id = p_po_id AND g.status IN ('received', 'partial') AND (p_gr_id IS NULL OR g.id = p_gr_id);
  IF cardinality(v_gr_ids) = 0 THEN RETURN v_changes; END IF;

  SELECT coalesce((coalesce(po.intl_shipping_cost_thb, 0) + coalesce(po.inbound_freight_thb, 0)) /
    nullif((SELECT sum(qty) FROM public.inv_po_items WHERE po_id = p_po_id), 0), 0)
  INTO v_po_rate FROM public.inv_po po WHERE po.id = p_po_id;

  PERFORM 1 FROM public.inv_stock_balances b WHERE EXISTS (
    SELECT 1 FROM public.inv_gr_items gi WHERE gi.gr_id = ANY(v_gr_ids) AND gi.product_id = b.product_id
  ) ORDER BY b.product_id FOR UPDATE OF b;
  PERFORM 1 FROM public.inv_stock_lots WHERE ref_type = 'inv_gr' AND ref_id = ANY(v_gr_ids) ORDER BY product_id, id FOR UPDATE;

  IF EXISTS (SELECT FROM public.inv_stock_movements WHERE ref_type = 'inv_gr' AND ref_id = ANY(v_gr_ids) AND movement_type = 'roll_auto_fg')
     OR EXISTS (SELECT FROM public.inv_stock_lots l JOIN public.inv_stock_lots child ON child.ref_type = 'safety_transfer' AND child.ref_id = l.id
          WHERE l.ref_type = 'inv_gr' AND l.ref_id = ANY(v_gr_ids)) THEN
    RAISE EXCEPTION 'ล็อตมีการแปรรูปหรือย้ายเข้าสต็อกสำรอง ให้บัญชีตรวจต้นทุนก่อนปรับค่าขนส่ง';
  END IF;

  -- Validate the original receipt/lot relationship before changing its value.
  IF EXISTS (
    SELECT FROM public.inv_gr_items gi WHERE gi.gr_id = ANY(v_gr_ids) AND gi.qty_received > 0 AND (
      (SELECT count(*) FROM public.inv_stock_lots l WHERE l.ref_type = 'inv_gr' AND l.ref_id = gi.gr_id AND l.product_id = gi.product_id
        AND l.qty_initial = gi.qty_received) <> 1 OR
      (SELECT count(*) FROM public.inv_stock_movements m WHERE m.ref_type = 'inv_gr' AND m.ref_id = gi.gr_id AND m.product_id = gi.product_id
        AND m.movement_type = 'gr' AND m.qty = gi.qty_received AND m.total_cost IS NOT NULL) <> 1 OR
      (SELECT count(*) FROM public.inv_po_items pi WHERE pi.po_id = p_po_id AND pi.product_id = gi.product_id) <> 1
    )
  ) THEN RAISE EXCEPTION 'ข้อมูลใบรับ ล็อต หรือรายการสต็อกไม่ตรงกัน กรุณาให้คลังตรวจสอบ'; END IF;

  FOR v_line IN
    SELECT l.id AS lot_id, gi.gr_id, g.gr_no, l.product_id, p.product_code, l.qty_initial, l.qty_remaining, l.unit_cost,
      l.gr_lot_was_reduced, m.id AS movement_id, m.total_cost,
      round(coalesce(pi.unit_price, 0) + v_po_rate + coalesce(g.dom_cost_per_piece, 0), 4) AS new_cost
    FROM public.inv_gr_items gi JOIN public.inv_gr g ON g.id = gi.gr_id
    JOIN public.inv_po_items pi ON pi.po_id = p_po_id AND pi.product_id = gi.product_id
    JOIN public.pr_products p ON p.id = gi.product_id
    JOIN public.inv_stock_lots l ON l.ref_type = 'inv_gr' AND l.ref_id = gi.gr_id AND l.product_id = gi.product_id AND l.qty_initial = gi.qty_received
    JOIN public.inv_stock_movements m ON m.ref_type = 'inv_gr' AND m.ref_id = gi.gr_id AND m.product_id = gi.product_id AND m.movement_type = 'gr' AND m.qty = gi.qty_received
    WHERE gi.gr_id = ANY(v_gr_ids) AND gi.qty_received > 0 ORDER BY l.product_id, l.id
  LOOP
    IF v_line.qty_remaining NOT BETWEEN 0 AND v_line.qty_initial THEN
      RAISE EXCEPTION 'จำนวนคงเหลือในล็อตผิดปกติ กรุณาให้คลังตรวจสอบ';
    END IF;
    v_issued := v_line.qty_initial - v_line.qty_remaining;
    v_old_value := v_line.total_cost;
    v_new_value := CASE WHEN v_issued = 0 THEN round(v_line.qty_initial * v_line.new_cost, 2)
      ELSE v_old_value + round(v_line.qty_remaining * (v_line.new_cost - v_line.unit_cost), 2) END;
    IF v_line.new_cost = v_line.unit_cost AND v_old_value = v_new_value THEN CONTINUE; END IF;
    IF (v_issued > 0 OR v_line.gr_lot_was_reduced) AND NOT coalesce(p_review, false) THEN
      RAISE EXCEPTION USING MESSAGE = 'พบล็อตที่เคยเบิกหรือตัดสต็อก ให้บัญชีตรวจส่วนต่างก่อนบันทึก', DETAIL = 'freight_review_required';
    END IF;

    UPDATE public.inv_stock_lots SET unit_cost = v_line.new_cost WHERE id = v_line.lot_id;
    UPDATE public.inv_stock_movements SET total_cost = v_new_value,
      unit_cost = CASE WHEN v_issued = 0 THEN v_line.new_cost ELSE round(v_new_value / v_line.qty_initial, 4) END
    WHERE id = v_line.movement_id;
    PERFORM public.fn_recalc_product_landed_cost(v_line.product_id);
    v_changes := v_changes || jsonb_build_array(jsonb_build_object(
      'gr_id', v_line.gr_id, 'gr_no', v_line.gr_no, 'product_id', v_line.product_id, 'product_code', v_line.product_code, 'remaining_qty', v_line.qty_remaining,
      'issued_qty', v_issued, 'requires_review', v_issued > 0 OR v_line.gr_lot_was_reduced,
      'old_unit_cost', v_line.unit_cost, 'new_unit_cost', v_line.new_cost,
      'inventory_difference', v_new_value - v_old_value,
      'issued_difference', round(v_issued * (v_line.new_cost - v_line.unit_cost), 2)
    ));
  END LOOP;
  RETURN v_changes;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_reprice_gr_freight(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.rpc_save_purchase_freight(p_po_id uuid, p_gr_id uuid, p_changes jsonb, p_reason text, p_review boolean DEFAULT false, p_preview boolean DEFAULT false, p_expected_lots jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_po public.inv_po%ROWTYPE;
  v_gr public.inv_gr%ROWTYPE;
  v_role text;
  v_origin jsonb := p_changes->'origin';
  v_amount numeric;
  v_rate numeric;
  v_currency text;
  v_origin_thb numeric;
  v_inbound numeric;
  v_domestic numeric;
  v_old jsonb;
  v_new jsonb;
  v_lots jsonb;
  v_qty numeric;
  v_po_changed boolean;
  v_dom_changed boolean;
  v_result jsonb;
BEGIN
  SELECT role INTO v_role FROM public.us_users WHERE id = auth.uid() AND is_active IS TRUE;
  IF v_role IS NULL OR v_role NOT IN ('superadmin', 'admin', 'account') THEN RAISE EXCEPTION 'ไม่มีสิทธิ์แก้ไขค่าขนส่ง'; END IF;
  IF p_review IS TRUE AND v_role NOT IN ('superadmin', 'account') THEN RAISE EXCEPTION 'ให้บัญชีหรือผู้ดูแลระบบสูงสุดตรวจส่วนต่างก่อนบันทึก'; END IF;
  IF jsonb_typeof(p_changes) IS DISTINCT FROM 'object' OR p_changes - ARRAY['origin','inbound','domestic'] <> '{}'::jsonb THEN
    RAISE EXCEPTION 'ข้อมูลค่าขนส่งไม่ถูกต้อง';
  END IF;
  IF coalesce(length(btrim(p_reason)), 0) NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'กรุณาระบุเหตุผลไม่เกิน 500 ตัวอักษร'; END IF;
  SELECT * INTO v_po FROM public.inv_po WHERE id = p_po_id FOR UPDATE;
  IF NOT FOUND OR v_po.status IS NULL OR v_po.status NOT IN ('open','ordered','partial','received','closed') THEN
    RAISE EXCEPTION 'PO ไม่อยู่ในสถานะที่แก้ไขค่าขนส่งได้';
  END IF;
  IF p_gr_id IS NOT NULL THEN
    SELECT * INTO v_gr FROM public.inv_gr WHERE id = p_gr_id AND po_id = p_po_id FOR UPDATE;
    IF NOT FOUND OR v_gr.status IS NULL OR v_gr.status NOT IN ('partial','received') THEN
      RAISE EXCEPTION 'GR ไม่อยู่ในสถานะที่แก้ไขค่าขนส่งได้';
    END IF;
  ELSIF p_changes ? 'domestic' THEN RAISE EXCEPTION 'ต้องระบุใบรับสำหรับค่าขนส่งภายในไทย';
  END IF;

  v_amount := v_po.intl_shipping_cost;
  v_rate := v_po.intl_exchange_rate;
  v_currency := v_po.intl_shipping_currency;
  v_origin_thb := v_po.intl_shipping_cost_thb;
  v_inbound := v_po.inbound_freight_thb;
  v_domestic := v_gr.dom_shipping_cost;
  IF v_origin IS NOT NULL THEN
    IF jsonb_typeof(v_origin) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'ข้อมูลค่าขนส่งถึงโกดังต้นทางไม่ถูกต้อง'; END IF;
    v_amount := round((v_origin->>'amount')::numeric, 2);
    v_currency := v_origin->>'currency';
    v_rate := CASE WHEN v_currency = 'THB' THEN 1 ELSE round((v_origin->>'rate')::numeric, 4) END;
    IF v_currency IS NULL OR v_currency NOT IN ('THB','CNY','USD','EUR','JPY') OR
      (v_rate IS NOT NULL AND NOT (v_rate > 0 AND v_rate < 100000000)) OR
      (v_amount > 0 AND v_rate IS NULL) THEN RAISE EXCEPTION 'กรุณาระบุสกุลเงินและอัตราแลกเปลี่ยนที่ถูกต้อง'; END IF;
    v_origin_thb := CASE WHEN v_amount = 0 THEN 0 ELSE round(v_amount * v_rate, 2) END;
  END IF;
  IF p_changes ? 'inbound' THEN v_inbound := round((p_changes->>'inbound')::numeric, 2); END IF;
  IF p_changes ? 'domestic' THEN v_domestic := round((p_changes->>'domestic')::numeric, 2); END IF;
  IF EXISTS (SELECT FROM unnest(ARRAY[v_amount, v_origin_thb, v_inbound, v_domestic]) n WHERE NOT (n >= 0 AND n < 1000000000000)) THEN
    RAISE EXCEPTION 'ค่าขนส่งต้องเป็นตัวเลขตั้งแต่ 0 และไม่เกินวงเงินที่ระบบรองรับ';
  END IF;

  v_old := jsonb_build_object('origin_thb', v_po.intl_shipping_cost_thb, 'origin_amount', v_po.intl_shipping_cost,
    'origin_rate', v_po.intl_exchange_rate, 'origin_currency', v_po.intl_shipping_currency, 'origin_method', v_po.intl_shipping_method,
    'inbound', v_po.inbound_freight_thb, 'domestic', v_gr.dom_shipping_cost);
  v_new := jsonb_build_object('origin_thb', v_origin_thb, 'origin_amount', v_amount, 'origin_rate', v_rate, 'origin_currency', v_currency,
    'origin_method', CASE WHEN v_origin ? 'method' THEN nullif(v_origin->>'method', '') ELSE v_po.intl_shipping_method END,
    'inbound', v_inbound, 'domestic', v_domestic);
  v_po_changed := (v_origin_thb, v_inbound) IS DISTINCT FROM (v_po.intl_shipping_cost_thb, v_po.inbound_freight_thb);
  v_dom_changed := v_domestic IS DISTINCT FROM v_gr.dom_shipping_cost;
  IF v_old = v_new THEN RETURN jsonb_build_object('lot_changes', '[]'::jsonb, 'changed', false); END IF;

  BEGIN
    IF (v_old - 'domestic') IS DISTINCT FROM (v_new - 'domestic') THEN
      UPDATE public.inv_po SET intl_shipping_cost = v_amount, intl_shipping_currency = v_currency,
        intl_exchange_rate = v_rate, intl_shipping_cost_thb = v_origin_thb, intl_shipping_method = v_new->>'origin_method',
        inbound_freight_thb = v_inbound, grand_total = coalesce(total_amount, 0) + coalesce(v_origin_thb, 0) + coalesce(v_inbound, 0)
      WHERE id = p_po_id;
    END IF;
    IF v_dom_changed THEN
      SELECT coalesce(sum(qty_received), 0) INTO v_qty FROM public.inv_gr_items WHERE gr_id = p_gr_id;
      IF v_qty <= 0 AND v_domestic > 0 THEN RAISE EXCEPTION 'ใบรับนี้ไม่มีจำนวนรับสำหรับกระจายค่าขนส่ง'; END IF;
      UPDATE public.inv_gr SET dom_shipping_cost = v_domestic,
        dom_cost_per_piece = round(v_domestic / nullif(v_qty, 0), 4) WHERE id = p_gr_id;
    END IF;
    IF v_po_changed OR v_dom_changed THEN
      v_lots := public.fn_reprice_gr_freight(p_po_id, CASE WHEN v_po_changed THEN NULL ELSE p_gr_id END, coalesce(p_review, false) OR p_preview IS TRUE);
    END IF;
    IF p_review IS TRUE AND coalesce(v_lots, '[]'::jsonb) IS DISTINCT FROM p_expected_lots THEN
      RAISE EXCEPTION USING MESSAGE = 'ยอดหรือต้นทุนล็อตเปลี่ยนระหว่างตรวจสอบ กรุณาตรวจส่วนต่างใหม่', DETAIL = 'freight_review_stale';
    END IF;
    v_result := jsonb_build_object('lot_changes', coalesce(v_lots, '[]'::jsonb), 'changed', true);
    IF p_preview IS TRUE THEN RAISE SQLSTATE 'PGR01'; END IF;
    INSERT INTO public.inv_freight_changes (po_id, gr_id, changed_by, reason, before_values, after_values, lot_changes)
    VALUES (p_po_id, p_gr_id, auth.uid(), btrim(p_reason), v_old, v_new, coalesce(v_lots, '[]'::jsonb));
  EXCEPTION WHEN SQLSTATE 'PGR01' THEN
    -- Roll back the preview with the same validation and calculations as a save.
    NULL;
  END;
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_save_purchase_freight(uuid, uuid, jsonb, text, boolean, boolean, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_save_purchase_freight(uuid, uuid, jsonb, text, boolean, boolean, jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.fn_update_product_landed_costs(p_po_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  PERFORM 1 FROM public.inv_po WHERE id = p_po_id FOR UPDATE;
  PERFORM public.fn_reprice_gr_freight(p_po_id, NULL, false);
END;
$$;

-- Use the same freight allocation when a new GR creates its lots.
CREATE OR REPLACE FUNCTION public.rpc_receive_gr_before_cases(p_po_id uuid, p_items jsonb, p_shipping jsonb DEFAULT '{}'::jsonb, p_user_id uuid DEFAULT NULL::uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    AS $$
DECLARE
  v_gr_id          UUID;
  v_gr_no          TEXT;
  v_item           JSONB;
  v_gr_item_id     UUID;
  v_images         JSONB;
  v_image          JSONB;
  v_image_count    INT;
  v_storage_path   TEXT;
  v_storage_bucket TEXT;
  v_size_bytes     BIGINT;
  v_sort_order     INT;
  v_has_shortage   BOOLEAN := FALSE;
  v_total_received NUMERIC := 0;
  v_dom_cost       NUMERIC(14,2);
  v_dom_cpp        NUMERIC(12,4);
  v_qty_recv       NUMERIC;
  v_qty_ord        NUMERIC;
  v_qty_short      NUMERIC;
  v_today          TEXT;
  v_seq            INT;
  v_all_fulfilled  BOOLEAN;
  v_intl_thb       NUMERIC;
  v_total_po_qty   NUMERIC;
  v_intl_cpp       NUMERIC;
  v_lot_rec        RECORD;
  v_lot_cost       NUMERIC;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM inv_po WHERE id = p_po_id AND status IN ('ordered', 'partial')) THEN
    RAISE EXCEPTION 'PO ไม่อยู่ในสถานะที่รับสินค้าได้';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('gr_no_gen'));

  v_today := to_char(NOW() AT TIME ZONE 'Asia/Bangkok', 'YYYYMMDD');

  SELECT COALESCE(MAX(CAST(SPLIT_PART(gr_no, '-', 3) AS INTEGER)), 0) + 1
  INTO v_seq
  FROM inv_gr
  WHERE gr_no LIKE 'GR-' || v_today || '-___';

  v_gr_no := 'GR-' || v_today || '-' || lpad(v_seq::text, 3, '0');

  INSERT INTO inv_gr (
    gr_no, po_id, status, received_by, received_at, note,
    dom_shipping_company, dom_shipping_cost, shortage_note
  )
  VALUES (
    v_gr_no, p_po_id, 'received', p_user_id, NOW(), p_shipping->>'note',
    p_shipping->>'dom_shipping_company',
    (p_shipping->>'dom_shipping_cost')::NUMERIC,
    p_shipping->>'shortage_note'
  )
  RETURNING id INTO v_gr_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_qty_recv  := (v_item->>'qty_received')::NUMERIC;
    v_qty_ord   := (v_item->>'qty_ordered')::NUMERIC;
    v_qty_short := GREATEST(v_qty_ord - v_qty_recv, 0);

    IF v_qty_short > 0 THEN
      v_has_shortage := TRUE;
    END IF;

    v_total_received := v_total_received + v_qty_recv;

    INSERT INTO inv_gr_items (gr_id, product_id, qty_received, qty_ordered, qty_shortage, shortage_note)
    VALUES (
      v_gr_id,
      (v_item->>'product_id')::UUID,
      v_qty_recv, v_qty_ord, v_qty_short,
      v_item->>'shortage_note'
    )
    RETURNING id INTO v_gr_item_id;

    v_images := COALESCE(v_item->'images', '[]'::JSONB);
    IF jsonb_typeof(v_images) <> 'array' THEN
      RAISE EXCEPTION 'images ต้องเป็น array (product_id=%)', (v_item->>'product_id');
    END IF;
    IF jsonb_array_length(v_images) > 5 THEN
      RAISE EXCEPTION 'แนบรูปได้ไม่เกิน 5 รูปต่อรายการสินค้า (product_id=%)', (v_item->>'product_id');
    END IF;

    v_image_count := 0;
    FOR v_image IN SELECT * FROM jsonb_array_elements(v_images)
    LOOP
      v_image_count := v_image_count + 1;
      v_storage_path := NULLIF(TRIM(v_image->>'storage_path'), '');
      IF v_storage_path IS NULL THEN
        RAISE EXCEPTION 'storage_path ห้ามว่าง (product_id=%)', (v_item->>'product_id');
      END IF;

      v_storage_bucket := COALESCE(NULLIF(TRIM(v_image->>'storage_bucket'), ''), 'gr-item-images');
      v_sort_order := COALESCE(NULLIF(v_image->>'sort_order', '')::INT, v_image_count);
      v_size_bytes := NULLIF(v_image->>'size_bytes', '')::BIGINT;

      INSERT INTO inv_gr_item_images (
        gr_item_id, storage_bucket, storage_path, file_name, mime_type, size_bytes, sort_order
      )
      VALUES (
        v_gr_item_id,
        v_storage_bucket,
        v_storage_path,
        NULLIF(TRIM(v_image->>'file_name'), ''),
        NULLIF(TRIM(v_image->>'mime_type'), ''),
        v_size_bytes,
        v_sort_order
      );
    END LOOP;

    UPDATE inv_po_items
    SET qty_received_total = qty_received_total + v_qty_recv
    WHERE po_id = p_po_id AND product_id = (v_item->>'product_id')::UUID;

    IF v_qty_recv > 0 THEN
      INSERT INTO inv_stock_balances (product_id, on_hand, reserved, safety_stock)
      VALUES ((v_item->>'product_id')::UUID, v_qty_recv, 0, 0)
      ON CONFLICT (product_id) DO UPDATE SET
        on_hand = inv_stock_balances.on_hand + v_qty_recv,
        updated_at = NOW();

      INSERT INTO inv_stock_movements (product_id, movement_type, qty, ref_type, ref_id, note, created_by)
      VALUES (
        (v_item->>'product_id')::UUID,
        'gr', v_qty_recv, 'inv_gr', v_gr_id,
        'รับเข้าจาก GR ' || v_gr_no, p_user_id
      );
    END IF;
  END LOOP;

  v_dom_cost := (p_shipping->>'dom_shipping_cost')::NUMERIC;
  v_dom_cpp  := CASE
    WHEN v_dom_cost IS NOT NULL AND v_dom_cost > 0 AND v_total_received > 0
    THEN ROUND(v_dom_cost / v_total_received, 4) ELSE 0 END;

  IF v_dom_cost IS NOT NULL AND v_dom_cost > 0 AND v_total_received > 0 THEN
    UPDATE inv_gr SET dom_cost_per_piece = v_dom_cpp WHERE id = v_gr_id;
  END IF;

  SELECT COALESCE(intl_shipping_cost_thb, 0) + COALESCE(inbound_freight_thb, 0) INTO v_intl_thb FROM inv_po WHERE id = p_po_id;
  SELECT COALESCE(SUM(qty), 0) INTO v_total_po_qty FROM inv_po_items WHERE po_id = p_po_id;
  v_intl_cpp := CASE WHEN v_total_po_qty > 0 THEN v_intl_thb / v_total_po_qty ELSE 0 END;

  FOR v_lot_rec IN
    SELECT sm.id AS movement_id, sm.product_id, sm.qty AS qty_recv,
           COALESCE(poi.unit_price, 0) AS unit_price
    FROM inv_stock_movements sm
    JOIN inv_po_items poi ON poi.po_id = p_po_id AND poi.product_id = sm.product_id
    WHERE sm.ref_type = 'inv_gr' AND sm.ref_id = v_gr_id
      AND sm.movement_type = 'gr' AND sm.qty > 0
  LOOP
    v_lot_cost := v_lot_rec.unit_price + v_intl_cpp + v_dom_cpp;

    INSERT INTO inv_stock_lots (product_id, qty_initial, qty_remaining, unit_cost, ref_type, ref_id)
    VALUES (v_lot_rec.product_id, v_lot_rec.qty_recv, v_lot_rec.qty_recv, v_lot_cost, 'inv_gr', v_gr_id);

    UPDATE inv_stock_movements
    SET unit_cost  = v_lot_cost,
        total_cost = v_lot_rec.qty_recv * v_lot_cost
    WHERE id = v_lot_rec.movement_id;

    PERFORM fn_recalc_product_landed_cost(v_lot_rec.product_id);
  END LOOP;

  IF v_has_shortage THEN
    UPDATE inv_gr SET status = 'partial' WHERE id = v_gr_id;
  END IF;

  SELECT NOT EXISTS (
    SELECT 1 FROM inv_po_items
    WHERE po_id = p_po_id
      AND (qty_received_total + COALESCE(resolution_qty, 0)) < qty
  ) INTO v_all_fulfilled;

  IF v_all_fulfilled THEN
    UPDATE inv_po SET status = 'received' WHERE id = p_po_id;
  ELSE
    UPDATE inv_po SET status = 'partial' WHERE id = p_po_id;
  END IF;

  RETURN jsonb_build_object(
    'id', v_gr_id,
    'gr_no', v_gr_no,
    'status', CASE WHEN v_has_shortage THEN 'partial' ELSE 'received' END,
    'total_received', v_total_received
  );
END;
$$;

CREATE OR REPLACE VIEW public.v_cost_safe_inv_po WITH (security_barrier='true') AS
 SELECT id,
    po_no,
    pr_id,
    status,
    ordered_by,
    ordered_at,
    note,
    created_at,
    updated_at,
    supplier_id,
    supplier_name,
    intl_shipping_method,
    intl_shipping_weight,
    intl_shipping_cbm,
    intl_shipping_cost,
    intl_shipping_currency,
    intl_exchange_rate,
    intl_shipping_cost_thb,
        CASE
            WHEN public.erp_can_view_cost() THEN total_amount
            ELSE NULL::numeric
        END AS total_amount,
        CASE
            WHEN public.erp_can_view_cost() THEN grand_total
            ELSE NULL::numeric
        END AS grand_total,
    created_by,
    expected_arrival_date,
    tracking_number,
    shipment_entries,
    receiving_note,
    inbound_freight_thb
   FROM public.inv_po
  WHERE ((auth.role() = 'authenticated'::text) AND ((auth.role() = 'authenticated'::text) OR (EXISTS ( SELECT 1
           FROM public.us_users
          WHERE ((us_users.id = auth.uid()) AND (us_users.role = ANY (ARRAY['superadmin'::text, 'admin'::text, 'account'::text, 'manager'::text])))))) AND true);

-- Historical price corrections include both PO freight legs in their audited totals.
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
  v_new_grand_total := v_new_total + COALESCE(v_po.intl_shipping_cost_thb, 0) + COALESCE(v_po.inbound_freight_thb, 0);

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
