CREATE OR REPLACE FUNCTION public.rpc_trial_balance_summary(p_start_date date, p_end_date date) RETURNS jsonb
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

  SELECT COUNT(*) FILTER (WHERE total_cost IS NOT NULL), COUNT(DISTINCT product_id),
         COALESCE(SUM(total_cost) FILTER (WHERE movement_type = 'gr'), 0),
         COALESCE(-SUM(total_cost) FILTER (WHERE movement_type IN ('pick', 'pick_reversal')), 0),
         COALESCE(SUM(total_cost) FILTER (WHERE movement_type IN ('return_requisition', 'return')), 0),
         COALESCE(ABS(SUM(total_cost) FILTER (WHERE movement_type = 'waste')), 0),
         COALESCE(SUM(total_cost) FILTER (WHERE movement_type = 'adjust'), 0),
         COALESCE(SUM(total_cost) FILTER (WHERE movement_type <> 'waste'), 0)
  INTO v_movement_count, v_product_count, v_purchases, v_cogs,
       v_returns, v_waste, v_adjustments, v_period_net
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

    v_beginning := v_ending - v_period_net;
  END IF;

  -- Aggregate WMS lines by bill or legacy work-order name before joining orders.
  -- A legacy work order can contain many lines and many bills in the same batch.
  WITH pick_lines AS (
    SELECT wo.order_id LIKE 'REQ-%' AS is_requisition,
           wo.source_order_id,
           CASE WHEN wo.source_order_id IS NULL THEN wo.order_id END AS work_order_name,
           BOOL_OR(sm.movement_type = 'pick') AS has_pick,
           -SUM(sm.total_cost) AS cost
    FROM inv_stock_movements sm
    LEFT JOIN wms_orders wo ON sm.ref_type = 'wms_orders' AND wo.id = sm.ref_id
    WHERE sm.created_at >= v_calc_start AND sm.created_at < v_period_end
      AND sm.movement_type IN ('pick', 'pick_reversal')
    GROUP BY 1, 2, 3
  ),
  legacy_links AS (
    SELECT p.work_order_name, p.has_pick, o.id AS order_id, o.channel_code, o.total_amount, o.status
    FROM pick_lines p
    JOIN or_orders o ON o.work_order_name = p.work_order_name
    WHERE p.is_requisition IS FALSE AND p.source_order_id IS NULL
  ),
  legacy_channels AS (
    SELECT work_order_name,
           CASE WHEN COUNT(DISTINCT channel_code) = 1 THEN MIN(channel_code) END AS channel_code
    FROM legacy_links
    GROUP BY work_order_name
  ),
  picked_orders AS (
    SELECT o.id AS order_id, o.channel_code, o.total_amount
    FROM pick_lines p
    JOIN or_orders o ON o.id = p.source_order_id
    WHERE p.is_requisition IS FALSE AND p.has_pick AND o.status <> 'ยกเลิก'
    UNION
    SELECT order_id, channel_code, total_amount
    FROM legacy_links
    WHERE has_pick AND status <> 'ยกเลิก'
  ),
  channel_entries AS (
    SELECT NULLIF(channel_code, '') AS channel_code, total_amount AS sales,
           0::numeric AS cost, 0::numeric AS refund
    FROM picked_orders
    UNION ALL
    SELECT NULLIF(COALESCE(o.channel_code, lc.channel_code), ''), 0, p.cost, 0
    FROM pick_lines p
    LEFT JOIN or_orders o ON o.id = p.source_order_id
    LEFT JOIN legacy_channels lc ON lc.work_order_name = p.work_order_name
    WHERE p.cost IS NOT NULL AND p.is_requisition IS NOT TRUE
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
         ) ORDER BY channel_code IS NULL, sales DESC, channel_code), '[]'::jsonb),
         (SELECT COALESCE(SUM(cost), 0) FROM pick_lines WHERE is_requisition)
  INTO v_gross_sales, v_refunds_approved, v_channels, v_requisition_cogs
  FROM report_channels;

  v_customer_cogs := v_cogs - v_requisition_cogs;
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
