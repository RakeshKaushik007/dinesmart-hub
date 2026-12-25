-- Blennix: online orders from Swiggy/Zomato (via Dyno). Additive only.

-- 1. Which of our branches each platform outlet is
CREATE TABLE public.aggregator_outlets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('swiggy','zomato')),
  external_outlet_id text NOT NULL CHECK (length(btrim(external_outlet_id)) > 0),
  is_enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (platform, external_outlet_id),
  UNIQUE (branch_id, platform)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.aggregator_outlets TO authenticated;
GRANT ALL ON public.aggregator_outlets TO service_role;
CREATE TRIGGER update_aggregator_outlets_updated_at
  BEFORE UPDATE ON public.aggregator_outlets
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- 2. Which of our dishes each platform item is
CREATE TABLE public.aggregator_item_map (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('swiggy','zomato')),
  external_item_id text NOT NULL CHECK (length(btrim(external_item_id)) > 0),
  external_item_name text,
  menu_item_id uuid NOT NULL REFERENCES public.menu_items(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (branch_id, platform, external_item_id)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.aggregator_item_map TO authenticated;
GRANT ALL ON public.aggregator_item_map TO service_role;
CREATE INDEX aggregator_item_map_menu_item_idx
  ON public.aggregator_item_map (menu_item_id);

-- 3. Online orders waiting for staff to accept or reject
CREATE TABLE public.aggregator_inbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('swiggy','zomato')),
  external_order_id text NOT NULL CHECK (length(btrim(external_order_id)) > 0),
  source text NOT NULL DEFAULT 'feed' CHECK (source IN ('feed','manual')),
  status text NOT NULL DEFAULT 'incoming'
    CHECK (status IN ('incoming','accepted','rejected')),
  customer_name text,
  customer_phone text,
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array'),
  subtotal numeric(10,2) NOT NULL DEFAULT 0,
  tax numeric(10,2) NOT NULL DEFAULT 0,
  discount numeric(10,2) NOT NULL DEFAULT 0,
  total numeric(10,2) NOT NULL DEFAULT 0,
  notes text,
  placed_at timestamptz NOT NULL DEFAULT now(),
  received_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  decided_by uuid,
  reject_reason text,
  order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  UNIQUE (platform, external_order_id)
);
GRANT SELECT ON public.aggregator_inbox TO authenticated;
GRANT ALL ON public.aggregator_inbox TO service_role;
CREATE INDEX aggregator_inbox_branch_status_idx
  ON public.aggregator_inbox (branch_id, status, received_at DESC);
CREATE INDEX aggregator_inbox_order_idx
  ON public.aggregator_inbox (order_id) WHERE order_id IS NOT NULL;

-- 4. Messages waiting to go back to the platform (sent by a later step)
CREATE TABLE public.aggregator_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('swiggy','zomato')),
  action text NOT NULL CHECK (action IN
    ('accept','reject','status','item_available','item_unavailable')),
  inbox_id uuid REFERENCES public.aggregator_inbox(id) ON DELETE CASCADE,
  external_ref text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','sent','failed','skipped')),
  attempts int NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
GRANT SELECT ON public.aggregator_outbox TO authenticated;
GRANT ALL ON public.aggregator_outbox TO service_role;
CREATE INDEX aggregator_outbox_pending_idx
  ON public.aggregator_outbox (created_at) WHERE state = 'pending';
CREATE INDEX aggregator_outbox_branch_created_idx
  ON public.aggregator_outbox (branch_id, created_at DESC);
CREATE INDEX aggregator_outbox_inbox_idx
  ON public.aggregator_outbox (inbox_id) WHERE inbox_id IS NOT NULL;

-- 5. Every incoming message, exactly as received
CREATE TABLE public.aggregator_webhook_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  payload jsonb,
  result text
);
GRANT SELECT ON public.aggregator_webhook_log TO authenticated;
GRANT ALL ON public.aggregator_webhook_log TO service_role;
CREATE INDEX aggregator_webhook_log_received_idx
  ON public.aggregator_webhook_log (received_at DESC);

-- 6. Who can see what. Nobody can write these tables directly from the app:
--    inbox and outbox change only through the functions below.
ALTER TABLE public.aggregator_outlets     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.aggregator_item_map    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.aggregator_inbox       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.aggregator_outbox      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.aggregator_webhook_log ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.aggregator_outlets, public.aggregator_item_map,
  public.aggregator_inbox, public.aggregator_outbox,
  public.aggregator_webhook_log FROM PUBLIC, anon;

CREATE POLICY "Branch staff view outlets" ON public.aggregator_outlets
  FOR SELECT TO authenticated
  USING (public.can_access_branch(branch_id));
CREATE POLICY "Managers insert outlets" ON public.aggregator_outlets
  FOR INSERT TO authenticated
  WITH CHECK ((select public.has_any_role((select auth.uid()), ARRAY['super_admin','admin','owner','branch_manager']::app_role[]))
         AND public.can_access_branch(branch_id));
CREATE POLICY "Managers update outlets" ON public.aggregator_outlets
  FOR UPDATE TO authenticated
  USING ((select public.has_any_role((select auth.uid()), ARRAY['super_admin','admin','owner','branch_manager']::app_role[]))
         AND public.can_access_branch(branch_id))
  WITH CHECK ((select public.has_any_role((select auth.uid()), ARRAY['super_admin','admin','owner','branch_manager']::app_role[]))
         AND public.can_access_branch(branch_id));
CREATE POLICY "Managers delete outlets" ON public.aggregator_outlets
  FOR DELETE TO authenticated
  USING ((select public.has_any_role((select auth.uid()), ARRAY['super_admin','admin','owner','branch_manager']::app_role[]))
         AND public.can_access_branch(branch_id));

CREATE POLICY "Branch staff view item map" ON public.aggregator_item_map
  FOR SELECT TO authenticated
  USING (public.can_access_branch(branch_id));
CREATE POLICY "Managers insert item map" ON public.aggregator_item_map
  FOR INSERT TO authenticated
  WITH CHECK ((select public.has_any_role((select auth.uid()), ARRAY['super_admin','admin','owner','branch_manager']::app_role[]))
         AND public.can_access_branch(branch_id));
CREATE POLICY "Managers update item map" ON public.aggregator_item_map
  FOR UPDATE TO authenticated
  USING ((select public.has_any_role((select auth.uid()), ARRAY['super_admin','admin','owner','branch_manager']::app_role[]))
         AND public.can_access_branch(branch_id))
  WITH CHECK ((select public.has_any_role((select auth.uid()), ARRAY['super_admin','admin','owner','branch_manager']::app_role[]))
         AND public.can_access_branch(branch_id));
CREATE POLICY "Managers delete item map" ON public.aggregator_item_map
  FOR DELETE TO authenticated
  USING ((select public.has_any_role((select auth.uid()), ARRAY['super_admin','admin','owner','branch_manager']::app_role[]))
         AND public.can_access_branch(branch_id));

CREATE POLICY "Branch staff view inbox" ON public.aggregator_inbox
  FOR SELECT TO authenticated
  USING (public.can_access_branch(branch_id));

CREATE POLICY "Managers view outbox" ON public.aggregator_outbox
  FOR SELECT TO authenticated
  USING ((select public.has_any_role((select auth.uid()), ARRAY['super_admin','admin','owner','branch_manager']::app_role[]))
         AND public.can_access_branch(branch_id));

CREATE POLICY "Admins view webhook log" ON public.aggregator_webhook_log
  FOR SELECT TO authenticated
  USING ((select public.has_any_role((select auth.uid()), ARRAY['super_admin','admin']::app_role[])));

-- 7. Find our dish for a platform item: the item map first, otherwise an
--    exact name match in that branch (used only when exactly one dish matches).
--    Only this branch's dishes (or shared dishes) are ever used, so a wrong
--    mapping can never take stock from another branch.
CREATE OR REPLACE FUNCTION public.aggregator_match_menu_item(
  _branch_id uuid, _platform text, _external_item_id text, _name text)
RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v uuid;
  n int;
BEGIN
  IF _external_item_id IS NOT NULL AND btrim(_external_item_id) <> '' THEN
    SELECT m.menu_item_id INTO v
    FROM aggregator_item_map m
    JOIN menu_items mi ON mi.id = m.menu_item_id
    WHERE m.branch_id = _branch_id
      AND m.platform = _platform
      AND m.external_item_id = btrim(_external_item_id)
      AND (mi.branch_id = _branch_id OR mi.branch_id IS NULL);
    IF v IS NOT NULL THEN
      RETURN v;
    END IF;
  END IF;

  IF _name IS NULL OR btrim(_name) = '' THEN
    RETURN NULL;
  END IF;

  SELECT count(*), min(mi.id::text)::uuid INTO n, v
  FROM menu_items mi
  WHERE (mi.branch_id = _branch_id OR mi.branch_id IS NULL)
    AND mi.is_active
    AND lower(btrim(mi.name)) = lower(btrim(_name));

  IF n = 1 THEN
    RETURN v;
  END IF;
  RETURN NULL;
END;
$$;

-- 8. Receive one order from the feed (called only by the webhook, never the app)
CREATE OR REPLACE FUNCTION public.aggregator_ingest(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_platform text := lower(btrim(p->>'platform'));
  v_order    text := btrim(p->>'external_order_id');
  v_outlet   text := btrim(p->>'external_outlet_id');
  v_items    jsonb := p->'items';
  v_branch   uuid;
  v_clean    jsonb := '[]'::jsonb;
  v_sum      numeric := 0;
  v_sub      numeric;
  v_tax      numeric;
  v_disc     numeric;
  v_total    numeric;
  v_name     text;
  v_qty      numeric;
  v_price    numeric;
  v_id       uuid;
  it         jsonb;
BEGIN
  IF v_platform IS NULL OR v_platform NOT IN ('swiggy','zomato') THEN
    RAISE EXCEPTION 'platform must be swiggy or zomato';
  END IF;
  IF v_order IS NULL OR v_order = '' THEN
    RAISE EXCEPTION 'external_order_id is required';
  END IF;
  IF v_outlet IS NULL OR v_outlet = '' THEN
    RAISE EXCEPTION 'external_outlet_id is required';
  END IF;
  IF v_items IS NULL OR jsonb_typeof(v_items) <> 'array'
     OR jsonb_array_length(v_items) = 0 THEN
    RAISE EXCEPTION 'items must be a non-empty list';
  END IF;

  SELECT o.branch_id INTO v_branch
  FROM aggregator_outlets o
  WHERE o.platform = v_platform
    AND o.external_outlet_id = v_outlet
    AND o.is_enabled;
  IF v_branch IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'unknown_or_disabled_outlet');
  END IF;

  FOR it IN SELECT value FROM jsonb_array_elements(v_items) LOOP
    v_name  := btrim(it->>'name');
    v_qty   := (it->>'quantity')::numeric;
    v_price := COALESCE((it->>'unit_price')::numeric, 0);
    IF v_name IS NULL OR v_name = '' THEN
      RAISE EXCEPTION 'every item needs a name';
    END IF;
    IF v_qty IS NULL OR v_qty <= 0 OR v_qty <> trunc(v_qty) THEN
      RAISE EXCEPTION 'item "%" needs a whole quantity above zero', v_name;
    END IF;
    IF v_price < 0 THEN
      RAISE EXCEPTION 'item "%" has a negative price', v_name;
    END IF;
    v_sum := v_sum + v_qty * v_price;
    v_clean := v_clean || jsonb_build_array(jsonb_build_object(
      'external_item_id', NULLIF(btrim(it->>'external_item_id'), ''),
      'name', v_name,
      'quantity', v_qty::int,
      'unit_price', v_price,
      'notes', NULLIF(btrim(it->>'notes'), '')
    ));
  END LOOP;

  v_sub   := COALESCE((p->>'subtotal')::numeric, v_sum);
  v_tax   := COALESCE((p->>'tax')::numeric, 0);
  v_disc  := COALESCE((p->>'discount')::numeric, 0);
  v_total := COALESCE((p->>'total')::numeric, v_sub + v_tax - v_disc);

  INSERT INTO aggregator_inbox (
    branch_id, platform, external_order_id, source,
    customer_name, customer_phone, items,
    subtotal, tax, discount, total, notes, placed_at)
  VALUES (
    v_branch, v_platform, v_order, 'feed',
    NULLIF(btrim(p->>'customer_name'), ''),
    NULLIF(btrim(p->>'customer_phone'), ''),
    v_clean, v_sub, v_tax, v_disc, v_total,
    NULLIF(btrim(p->>'notes'), ''),
    COALESCE((p->>'placed_at')::timestamptz, now()))
  ON CONFLICT (platform, external_order_id) DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    SELECT i.id INTO v_id FROM aggregator_inbox i
    WHERE i.platform = v_platform AND i.external_order_id = v_order;
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'inbox_id', v_id);
  END IF;
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'inbox_id', v_id);
END;
$$;

-- 9. Turn a waiting order into a real order (internal; the app calls 10 or 12)
CREATE OR REPLACE FUNCTION public.aggregator_accept_internal(
  p_inbox_id uuid, p_notify boolean)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  r       aggregator_inbox%ROWTYPE;
  v_order uuid;
  v_menu  uuid;
  v_qty   int;
  v_price numeric;
  it      jsonb;
BEGIN
  SELECT * INTO r FROM aggregator_inbox WHERE id = p_inbox_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found';
  END IF;
  IF NOT public.can_access_branch(r.branch_id) THEN
    RAISE EXCEPTION 'You cannot accept orders for this branch';
  END IF;
  IF r.status <> 'incoming' THEN
    RAISE EXCEPTION 'This order was already %', r.status;
  END IF;

  INSERT INTO orders (
    branch_id, order_type, order_source, status, payment_mode,
    customer_name, customer_phone, subtotal, tax, discount, total,
    notes, accepted_at, created_by)
  VALUES (
    r.branch_id, 'online', r.platform::order_source, 'accepted', r.platform,
    r.customer_name, r.customer_phone, r.subtotal, r.tax, r.discount, r.total,
    concat_ws(' | ', initcap(r.platform) || ' order ' || r.external_order_id, r.notes),
    now(), auth.uid())
  RETURNING id INTO v_order;

  FOR it IN SELECT value FROM jsonb_array_elements(r.items) LOOP
    v_qty   := (it->>'quantity')::int;
    v_price := COALESCE((it->>'unit_price')::numeric, 0);
    v_menu  := COALESCE(
      NULLIF(it->>'menu_item_id', '')::uuid,
      public.aggregator_match_menu_item(r.branch_id, r.platform,
                                        it->>'external_item_id', it->>'name'));
    INSERT INTO order_items (
      order_id, menu_item_id, item_name, quantity, unit_price, total_price, notes)
    VALUES (
      v_order, v_menu, it->>'name', v_qty, v_price, v_qty * v_price,
      NULLIF(it->>'notes', ''));
  END LOOP;

  UPDATE aggregator_inbox
  SET status = 'accepted', decided_at = now(), decided_by = auth.uid(),
      order_id = v_order
  WHERE id = r.id;

  IF p_notify THEN
    INSERT INTO aggregator_outbox (branch_id, platform, action, inbox_id, external_ref)
    VALUES (r.branch_id, r.platform, 'accept', r.id, r.external_order_id);
  END IF;

  RETURN v_order;
END;
$$;

-- 10. Staff press Accept
CREATE OR REPLACE FUNCTION public.aggregator_accept(p_inbox_id uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  RETURN public.aggregator_accept_internal(p_inbox_id, true);
END;
$$;

-- 11. Staff press Reject
CREATE OR REPLACE FUNCTION public.aggregator_reject(p_inbox_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  r aggregator_inbox%ROWTYPE;
  v_reason text := left(btrim(COALESCE(p_reason, '')), 300);
BEGIN
  IF v_reason = '' THEN
    RAISE EXCEPTION 'Please give a reason';
  END IF;
  SELECT * INTO r FROM aggregator_inbox WHERE id = p_inbox_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found';
  END IF;
  IF NOT public.can_access_branch(r.branch_id) THEN
    RAISE EXCEPTION 'You cannot reject orders for this branch';
  END IF;
  IF r.status <> 'incoming' THEN
    RAISE EXCEPTION 'This order was already %', r.status;
  END IF;

  UPDATE aggregator_inbox
  SET status = 'rejected', decided_at = now(), decided_by = auth.uid(),
      reject_reason = v_reason
  WHERE id = r.id;

  IF r.source = 'feed' THEN
    INSERT INTO aggregator_outbox (branch_id, platform, action, inbox_id, external_ref, payload)
    VALUES (r.branch_id, r.platform, 'reject', r.id, r.external_order_id,
            jsonb_build_object('reason', v_reason));
  END IF;
END;
$$;

-- 12. Staff type in an order they already accepted on the Swiggy/Zomato tablet
CREATE OR REPLACE FUNCTION public.aggregator_manual_order(p jsonb)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_branch   uuid := NULLIF(p->>'branch_id', '')::uuid;
  v_platform text := lower(btrim(p->>'platform'));
  v_ext      text := NULLIF(btrim(p->>'external_order_id'), '');
  v_items    jsonb := p->'items';
  v_clean    jsonb := '[]'::jsonb;
  v_sub      numeric := 0;
  v_tax      numeric;
  v_menu     uuid;
  v_name     text;
  v_qty      numeric;
  v_price    numeric;
  v_id       uuid;
  it         jsonb;
BEGIN
  IF v_branch IS NULL OR NOT public.can_access_branch(v_branch) THEN
    RAISE EXCEPTION 'You cannot add orders for this branch';
  END IF;
  IF v_platform IS NULL OR v_platform NOT IN ('swiggy','zomato') THEN
    RAISE EXCEPTION 'platform must be swiggy or zomato';
  END IF;
  IF v_items IS NULL OR jsonb_typeof(v_items) <> 'array'
     OR jsonb_array_length(v_items) = 0 THEN
    RAISE EXCEPTION 'Add at least one item';
  END IF;

  FOR it IN SELECT value FROM jsonb_array_elements(v_items) LOOP
    v_menu  := NULLIF(it->>'menu_item_id', '')::uuid;
    v_qty   := (it->>'quantity')::numeric;
    v_price := COALESCE((it->>'unit_price')::numeric, 0);
    SELECT mi.name INTO v_name FROM menu_items mi
    WHERE mi.id = v_menu AND (mi.branch_id = v_branch OR mi.branch_id IS NULL);
    IF v_name IS NULL THEN
      RAISE EXCEPTION 'Pick each item from this branch''s menu';
    END IF;
    IF v_qty IS NULL OR v_qty <= 0 OR v_qty <> trunc(v_qty) THEN
      RAISE EXCEPTION 'Quantity for "%" must be a whole number above zero', v_name;
    END IF;
    IF v_price < 0 THEN
      RAISE EXCEPTION 'Price for "%" cannot be negative', v_name;
    END IF;
    v_sub := v_sub + v_qty * v_price;
    v_clean := v_clean || jsonb_build_array(jsonb_build_object(
      'menu_item_id', v_menu, 'name', v_name,
      'quantity', v_qty::int, 'unit_price', v_price));
  END LOOP;

  -- Same 5% tax the old manual-entry screen used.
  v_tax := round(v_sub * 0.05, 2);

  BEGIN
    INSERT INTO aggregator_inbox (
      branch_id, platform, external_order_id, source, customer_name,
      items, subtotal, tax, discount, total)
    VALUES (
      v_branch, v_platform,
      COALESCE(v_ext, 'MANUAL-' || gen_random_uuid()::text), 'manual',
      NULLIF(btrim(p->>'customer_name'), ''),
      v_clean, v_sub, v_tax, 0, v_sub + v_tax)
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'This % order number was already entered', initcap(v_platform);
  END;

  RETURN public.aggregator_accept_internal(v_id, false);
END;
$$;

-- 13. Recorder: note status changes of feed orders, for sending back later.
--     Never blocks the order update.
CREATE OR REPLACE FUNCTION public.aggregator_queue_status_change()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  r record;
BEGIN
  IF NEW.order_source NOT IN ('swiggy','zomato')
     OR NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;
  BEGIN
    SELECT i.id, i.branch_id, i.platform, i.external_order_id, i.source INTO r
    FROM aggregator_inbox i WHERE i.order_id = NEW.id LIMIT 1;
    IF FOUND AND r.source = 'feed' THEN
      INSERT INTO aggregator_outbox (branch_id, platform, action, inbox_id, external_ref, payload)
      VALUES (r.branch_id, r.platform, 'status', r.id, r.external_order_id,
              jsonb_build_object('from', OLD.status, 'to', NEW.status));
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE LOG 'aggregator_queue_status_change: % %', SQLERRM, SQLSTATE;
  END;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_aggregator_status_outbox
  AFTER UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.aggregator_queue_status_change();

-- 14. Recorder: note dishes switched off/on, for every mapped platform item.
--     Never blocks the menu update.
CREATE OR REPLACE FUNCTION public.aggregator_queue_item_availability()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NEW.is_available IS NOT DISTINCT FROM OLD.is_available THEN
    RETURN NEW;
  END IF;
  BEGIN
    INSERT INTO aggregator_outbox (branch_id, platform, action, external_ref, payload)
    SELECT m.branch_id, m.platform,
           CASE WHEN NEW.is_available THEN 'item_available' ELSE 'item_unavailable' END,
           m.external_item_id,
           jsonb_build_object('menu_item_id', NEW.id, 'name', NEW.name)
    FROM aggregator_item_map m
    JOIN aggregator_outlets o
      ON o.branch_id = m.branch_id AND o.platform = m.platform AND o.is_enabled
    WHERE m.menu_item_id = NEW.id;
  EXCEPTION WHEN OTHERS THEN
    RAISE LOG 'aggregator_queue_item_availability: % %', SQLERRM, SQLSTATE;
  END;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_aggregator_item_outbox
  AFTER UPDATE OF is_available ON public.menu_items
  FOR EACH ROW EXECUTE FUNCTION public.aggregator_queue_item_availability();

-- 15. Who may call what
REVOKE ALL ON FUNCTION public.aggregator_ingest(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.aggregator_ingest(jsonb) TO service_role;

REVOKE ALL ON FUNCTION public.aggregator_accept_internal(uuid, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.aggregator_match_menu_item(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.aggregator_queue_status_change() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.aggregator_queue_item_availability() FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.aggregator_accept(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.aggregator_reject(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.aggregator_manual_order(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.aggregator_accept(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.aggregator_reject(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.aggregator_manual_order(jsonb) TO authenticated;

-- 16. Live updates for the Aggregator Orders screen
ALTER PUBLICATION supabase_realtime ADD TABLE public.aggregator_inbox;
