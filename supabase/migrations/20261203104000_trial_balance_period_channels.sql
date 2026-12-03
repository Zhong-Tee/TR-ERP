CREATE FUNCTION public.check_trial_balance_period(p_start_date date, p_end_date date)
RETURNS void
LANGUAGE plpgsql STABLE
SET search_path = ''
AS $$
BEGIN
  IF NOT COALESCE(public.check_user_role(auth.uid(), ARRAY['superadmin', 'admin', 'sales-tr', 'account']), false) THEN
    RAISE EXCEPTION 'ไม่มีสิทธิ์ดูงบต้นทุนขาย' USING ERRCODE = '42501';
  END IF;
  IF p_start_date IS NULL OR p_end_date IS NULL OR NOT isfinite(p_start_date)
     OR NOT isfinite(p_end_date) OR p_start_date > p_end_date THEN
    RAISE EXCEPTION 'กรุณาระบุช่วงวันที่ให้ถูกต้อง' USING ERRCODE = '22023';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.check_trial_balance_period(date, date) FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.rpc_trial_balance_summary(p_start_date date, p_end_date date) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path = public, pg_temp
    AS $$
DECLARE
  v_period_start TIMESTAMPTZ;
  v_period_end   TIMESTAMPTZ;
  v_calc_start  TIMESTAMPTZ;
  v_use_epoch   BOOLEAN := FALSE;
  v_epoch_id    BIGINT;
  v_epoch_start TIMESTAMPTZ;
  v_opening_inventory NUMERIC := 0;
  v_opening_safety    NUMERIC := 0;
  v_net_before_period  NUMERIC := 0;
  v_purchases        NUMERIC := 0;
  v_cogs             NUMERIC := 0;
  v_requisition_cogs NUMERIC := 0;
  v_customer_cogs    NUMERIC := 0;
  v_returns          NUMERIC := 0;
  v_waste            NUMERIC := 0;
  v_adjustments      NUMERIC := 0;
  v_current_lot_val  NUMERIC := 0;
  v_current_ss_val   NUMERIC := 0;
  v_after_period_net NUMERIC := 0;
  v_period_net        NUMERIC := 0;
  v_ending           NUMERIC := 0;
  v_beginning        NUMERIC := 0;
  v_movement_count   INT := 0;
  v_product_count    INT := 0;
  v_gross_sales      NUMERIC := 0;
  v_refunds_approved NUMERIC := 0;
  v_net_sales        NUMERIC := 0;
  v_gross_profit     NUMERIC := 0;
  v_gross_margin_pct NUMERIC := 0;
  v_channels         JSONB;
  v_rec              RECORD;
BEGIN
  PERFORM public.check_trial_balance_period(p_start_date, p_end_date);
  v_period_start := p_start_date::timestamp AT TIME ZONE 'Asia/Bangkok';
  v_period_end := (p_end_date + 1)::timestamp AT TIME ZONE 'Asia/Bangkok';
  v_calc_start := v_period_start;

  SELECT id, started_at
  INTO v_epoch_id, v_epoch_start
  FROM ac_inventory_epochs
  WHERE is_active = TRUE
  ORDER BY started_at DESC, id DESC
  LIMIT 1;

  IF v_epoch_id IS NOT NULL AND v_period_end > v_epoch_start THEN
    v_use_epoch := TRUE;
    IF v_epoch_start > v_calc_start THEN
      v_calc_start := v_epoch_start;
    END IF;
  END IF;

  FOR v_rec IN
    SELECT movement_type,
           SUM(total_cost) AS total,
           COUNT(*)        AS cnt
    FROM inv_stock_movements
    WHERE created_at >= v_calc_start AND created_at < v_period_end
      AND total_cost IS NOT NULL
    GROUP BY movement_type
  LOOP
    v_movement_count := v_movement_count + v_rec.cnt;
    CASE v_rec.movement_type
      WHEN 'gr'                   THEN v_purchases   := v_rec.total;
      WHEN 'pick'                 THEN v_cogs        := v_cogs - v_rec.total;
      WHEN 'pick_reversal'        THEN v_cogs        := v_cogs - v_rec.total;
      WHEN 'return_requisition'   THEN v_returns     := v_returns + v_rec.total;
      WHEN 'return'               THEN v_returns     := v_returns + v_rec.total;
      WHEN 'waste'                THEN v_waste       := ABS(v_rec.total);
      WHEN 'adjust'               THEN v_adjustments := v_rec.total;
      ELSE NULL;
    END CASE;
  END LOOP;

  SELECT COUNT(DISTINCT product_id) INTO v_product_count
  FROM inv_stock_movements
  WHERE created_at >= v_calc_start AND created_at < v_period_end;

  WITH safety_qty AS (
    SELECT product_id, SUM(qty_remaining) AS ss_qty
    FROM inv_stock_lots
    WHERE qty_remaining > 0
      AND is_safety_stock = TRUE
    GROUP BY product_id
  )
  SELECT COALESCE(SUM(sq.ss_qty * fn_get_latest_gr_lot_cost(sq.product_id)), 0)
  INTO v_current_ss_val
  FROM safety_qty sq;

  IF v_use_epoch THEN
    SELECT
      COALESCE(SUM(opening_value), 0),
      COALESCE(SUM(opening_safety_value), 0)
    INTO v_opening_inventory, v_opening_safety
    FROM ac_inventory_epoch_openings
    WHERE epoch_id = v_epoch_id;

    IF v_period_start > v_epoch_start THEN
      SELECT COALESCE(SUM(total_cost), 0)
      INTO v_net_before_period
      FROM inv_stock_movements
      WHERE created_at >= v_epoch_start
        AND created_at < v_period_start
        AND movement_type <> 'waste'
        AND total_cost IS NOT NULL;
    END IF;

    v_beginning := v_opening_inventory + v_net_before_period;

    SELECT COALESCE(SUM(total_cost), 0)
    INTO v_period_net
    FROM inv_stock_movements
    WHERE created_at >= v_calc_start AND created_at < v_period_end
      AND movement_type <> 'waste'
      AND total_cost IS NOT NULL;

    v_ending := v_beginning + v_period_net;
    v_current_ss_val := COALESCE(v_current_ss_val, v_opening_safety);
  ELSE
    SELECT COALESCE(SUM(qty_remaining * unit_cost), 0)
    INTO v_current_lot_val
    FROM inv_stock_lots
    WHERE qty_remaining > 0 AND is_safety_stock = FALSE;

    SELECT COALESCE(SUM(total_cost), 0)
    INTO v_after_period_net
    FROM inv_stock_movements
    WHERE created_at >= v_period_end
      AND movement_type <> 'waste'
      AND total_cost IS NOT NULL;

    v_ending := v_current_lot_val - v_after_period_net;

    SELECT COALESCE(SUM(total_cost), 0)
    INTO v_period_net
    FROM inv_stock_movements
    WHERE created_at >= v_period_start AND created_at < v_period_end
      AND movement_type <> 'waste'
      AND total_cost IS NOT NULL;

    v_beginning := v_ending - v_period_net;
  END IF;

  SELECT COALESCE(-SUM(sm.total_cost), 0)
  INTO v_requisition_cogs
  FROM inv_stock_movements sm
  JOIN wms_orders wo ON wo.id = sm.ref_id
  WHERE sm.created_at >= v_calc_start
    AND sm.created_at < v_period_end
    AND sm.ref_type = 'wms_orders'
    AND sm.movement_type IN ('pick', 'pick_reversal')
    AND sm.total_cost IS NOT NULL
    AND wo.order_id LIKE 'REQ-%';

  v_customer_cogs := v_cogs - v_requisition_cogs;

  WITH picks AS (
    SELECT sm.ref_type, sm.ref_id, sm.movement_type, SUM(sm.total_cost) AS cost
    FROM inv_stock_movements sm
    WHERE sm.created_at >= v_calc_start AND sm.created_at < v_period_end
      AND sm.movement_type IN ('pick', 'pick_reversal')
    GROUP BY sm.ref_type, sm.ref_id, sm.movement_type
  ),
  work_lines AS (
    SELECT DISTINCT wo.id, wo.order_id, wo.source_order_id
    FROM picks p
    JOIN wms_orders wo ON p.ref_type = 'wms_orders' AND wo.id = p.ref_id
    WHERE wo.order_id NOT LIKE 'REQ-%'
  ),
  order_links AS (
    SELECT w.id AS line_id, o.id AS order_id, o.channel_code, o.total_amount, o.status
    FROM work_lines w
    JOIN or_orders o ON o.id = w.source_order_id
    UNION ALL
    SELECT w.id, o.id, o.channel_code, o.total_amount, o.status
    FROM work_lines w
    JOIN or_orders o ON o.work_order_name = w.order_id
    WHERE w.source_order_id IS NULL
  ),
  line_channels AS (
    SELECT line_id, CASE WHEN COUNT(DISTINCT channel_code) = 1 THEN MIN(channel_code) END AS channel_code
    FROM order_links
    GROUP BY line_id
  ),
  picked_orders AS (
    SELECT DISTINCT ol.order_id, NULLIF(ol.channel_code, '') AS channel_code, ol.total_amount
    FROM order_links ol
    JOIN picks p ON p.ref_type = 'wms_orders' AND p.ref_id = ol.line_id AND p.movement_type = 'pick'
    WHERE ol.status <> 'ยกเลิก'
  ),
  channel_entries AS (
    SELECT channel_code, total_amount AS sales, 0::numeric AS cost, 0::numeric AS refund
    FROM picked_orders
    UNION ALL
    SELECT NULLIF(lc.channel_code, ''), 0,
           -p.cost, 0
    FROM picks p
    LEFT JOIN wms_orders wo ON p.ref_type = 'wms_orders' AND wo.id = p.ref_id
    LEFT JOIN line_channels lc ON lc.line_id = wo.id
    WHERE p.cost IS NOT NULL
      AND (wo.order_id IS NULL OR wo.order_id NOT LIKE 'REQ-%')
    UNION ALL
    SELECT NULLIF(o.channel_code, ''), 0, 0, r.amount
    FROM ac_refunds r
    JOIN or_orders o ON o.id = r.order_id
    WHERE r.status = 'approved'
      AND o.shipped_time >= v_calc_start AND o.shipped_time < v_period_end
  ),
  channel_totals AS (
    SELECT channel_code, COALESCE(SUM(sales), 0) AS sales,
           COALESCE(SUM(cost), 0) AS cost, COALESCE(SUM(refund), 0) AS refund
    FROM channel_entries
    GROUP BY channel_code
  ),
  report_channels AS (
    SELECT channel_code,
           COALESCE(ch.channel_name, channel_code, 'ไม่ระบุช่องทาง') AS channel_name,
           sales, cost, refund, ROUND(sales / 1.07, 2) AS net_sales
    FROM channel_totals
    LEFT JOIN channels ch USING (channel_code)
  )
  SELECT COALESCE(SUM(sales), 0), COALESCE(SUM(refund), 0),
         COALESCE(jsonb_agg(jsonb_build_object(
           'channel_code', channel_code, 'channel_name', channel_name,
           'gross_sales', ROUND(sales, 2), 'refunds_approved', ROUND(refund, 2),
           'net_sales', net_sales, 'cogs', ROUND(cost, 2),
           'gross_profit', ROUND(net_sales - cost, 2),
           'gross_margin_pct', COALESCE(ROUND((net_sales - cost) / NULLIF(net_sales, 0) * 100, 2), 0)
         ) ORDER BY channel_code IS NULL, sales DESC, channel_code), '[]'::jsonb)
  INTO v_gross_sales, v_refunds_approved, v_channels
  FROM report_channels;

  v_net_sales := ROUND(v_gross_sales / 1.07, 2);
  v_gross_profit := v_net_sales - v_cogs;
  v_gross_margin_pct := CASE
    WHEN ABS(v_net_sales) < 0.000001 THEN 0
    ELSE (v_gross_profit / v_net_sales) * 100
  END;

  RETURN jsonb_build_object(
    'beginning_inventory', ROUND(v_beginning, 2),
    'ending_inventory',    ROUND(v_ending, 2),
    'safety_stock_value',  ROUND(v_current_ss_val, 2),
    'purchases',           ROUND(v_purchases, 2),
    'cogs',                ROUND(v_cogs, 2),
    'requisition_cogs',    ROUND(v_requisition_cogs, 2),
    'customer_cogs',       ROUND(v_customer_cogs, 2),
    'returns',             ROUND(v_returns, 2),
    'waste',               ROUND(v_waste, 2),
    'adjustments',         ROUND(v_adjustments, 2),
    'gross_sales',         ROUND(v_gross_sales, 2),
    'refunds_approved',    ROUND(v_refunds_approved, 2),
    'net_sales',           ROUND(v_net_sales, 2),
    'gross_profit',        ROUND(v_gross_profit, 2),
    'gross_margin_pct',    ROUND(v_gross_margin_pct, 2),
    'channels',            v_channels,
    'movement_count',      v_movement_count,
    'product_count',       v_product_count
  );
END;
$$;
CREATE FUNCTION public.rpc_trial_balance_products(p_start_date date, p_end_date date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_start timestamptz;
  v_end timestamptz;
  v_epoch_id bigint;
  v_epoch_start timestamptz;
  v_result jsonb;
BEGIN
  PERFORM public.check_trial_balance_period(p_start_date, p_end_date);
  v_start := p_start_date::timestamp AT TIME ZONE 'Asia/Bangkok';
  v_end := (p_end_date + 1)::timestamp AT TIME ZONE 'Asia/Bangkok';

  SELECT id, started_at INTO v_epoch_id, v_epoch_start
  FROM ac_inventory_epochs
  WHERE is_active
  ORDER BY started_at DESC, id DESC
  LIMIT 1;

  IF v_epoch_start >= v_end THEN
    v_epoch_id := NULL;
    v_epoch_start := NULL;
  END IF;

  WITH base AS (
    SELECT product_id, opening_qty AS qty, opening_value AS value
    FROM ac_inventory_epoch_openings WHERE epoch_id = v_epoch_id
    UNION ALL
    SELECT product_id, SUM(qty_remaining), SUM(qty_remaining * unit_cost)
    FROM inv_stock_lots
    WHERE v_epoch_id IS NULL AND qty_remaining > 0 AND is_safety_stock = FALSE
    GROUP BY product_id
  ),
  safety AS (
    SELECT product_id, SUM(qty_remaining) AS qty
    FROM inv_stock_lots
    WHERE qty_remaining > 0 AND is_safety_stock = TRUE
    GROUP BY product_id
  ),
  outside_period AS (
    SELECT product_id, SUM(qty) AS qty, SUM(total_cost) AS value
    FROM inv_stock_movements
    WHERE total_cost IS NOT NULL AND movement_type <> 'waste'
      AND ((v_epoch_id IS NULL AND created_at >= v_end)
        OR (v_epoch_id IS NOT NULL AND created_at >= v_epoch_start AND created_at < v_start))
    GROUP BY product_id
  ),
  movements AS (
    SELECT product_id,
      SUM(qty) FILTER (WHERE movement_type <> 'waste') AS net_qty,
      SUM(total_cost) FILTER (WHERE movement_type <> 'waste') AS net_value,
      SUM(qty) FILTER (WHERE movement_type = 'gr') AS purchases_qty,
      SUM(total_cost) FILTER (WHERE movement_type = 'gr') AS purchases_value,
      -SUM(qty) FILTER (WHERE movement_type IN ('pick', 'pick_reversal')) AS cogs_qty,
      -SUM(total_cost) FILTER (WHERE movement_type IN ('pick', 'pick_reversal')) AS cogs_value,
      SUM(qty) FILTER (WHERE movement_type IN ('return', 'return_requisition')) AS returns_qty,
      SUM(total_cost) FILTER (WHERE movement_type IN ('return', 'return_requisition')) AS returns_value,
      SUM(ABS(qty)) FILTER (WHERE movement_type = 'waste') AS waste_qty,
      SUM(ABS(total_cost)) FILTER (WHERE movement_type = 'waste') AS waste_value,
      SUM(qty) FILTER (WHERE movement_type = 'adjust') AS adjust_qty,
      SUM(total_cost) FILTER (WHERE movement_type = 'adjust') AS adjust_value
    FROM inv_stock_movements
    WHERE created_at >= GREATEST(v_start, v_epoch_start) AND created_at < v_end
      AND total_cost IS NOT NULL
    GROUP BY product_id
  ),
  product_ids AS (
    SELECT product_id FROM base
    UNION SELECT product_id FROM safety
    UNION SELECT product_id FROM outside_period
    UNION SELECT product_id FROM movements
  ),
  balances AS (
    SELECT p.id AS product_id, p.product_code, p.product_name,
      COALESCE(b.qty, 0) + CASE WHEN v_epoch_id IS NULL THEN -COALESCE(op.qty, 0) - COALESCE(m.net_qty, 0) ELSE COALESCE(op.qty, 0) END AS beginning_qty,
      COALESCE(b.value, 0) + CASE WHEN v_epoch_id IS NULL THEN -COALESCE(op.value, 0) - COALESCE(m.net_value, 0) ELSE COALESCE(op.value, 0) END AS beginning_value,
      COALESCE(m.net_qty, 0) AS net_qty, COALESCE(m.net_value, 0) AS net_value,
      COALESCE(s.qty, 0) AS safety_stock_qty,
      COALESCE(m.purchases_qty, 0) AS purchases_qty, COALESCE(m.purchases_value, 0) AS purchases_value,
      COALESCE(m.cogs_qty, 0) AS cogs_qty, COALESCE(m.cogs_value, 0) AS cogs_value,
      COALESCE(m.returns_qty, 0) AS returns_qty, COALESCE(m.returns_value, 0) AS returns_value,
      COALESCE(m.waste_qty, 0) AS waste_qty, COALESCE(m.waste_value, 0) AS waste_value,
      COALESCE(m.adjust_qty, 0) AS adjust_qty, COALESCE(m.adjust_value, 0) AS adjust_value
    FROM product_ids ids
    JOIN pr_products p ON p.id = ids.product_id
    LEFT JOIN base b ON b.product_id = ids.product_id
    LEFT JOIN outside_period op ON op.product_id = ids.product_id
    LEFT JOIN movements m ON m.product_id = ids.product_id
    LEFT JOIN safety s ON s.product_id = ids.product_id
  ),
  results AS (
    SELECT product_id, product_code, product_name,
      beginning_qty, ROUND(beginning_value, 2) AS beginning_value,
      beginning_qty + net_qty AS ending_qty, ROUND(beginning_value + net_value, 2) AS ending_value,
      safety_stock_qty, ROUND(safety_stock_qty * COALESCE(fn_get_latest_gr_lot_cost(product_id), 0), 2) AS safety_stock_value,
      purchases_qty, ROUND(purchases_value, 2) AS purchases_value,
      cogs_qty, ROUND(cogs_value, 2) AS cogs_value,
      returns_qty, ROUND(returns_value, 2) AS returns_value,
      waste_qty, ROUND(waste_value, 2) AS waste_value,
      adjust_qty, ROUND(adjust_value, 2) AS adjust_value
    FROM balances
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(results) ORDER BY product_code), '[]'::jsonb)
  INTO v_result
  FROM results;
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_trial_balance_summary(date, date) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rpc_trial_balance_products(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_trial_balance_summary(date, date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_trial_balance_products(date, date) TO authenticated;
