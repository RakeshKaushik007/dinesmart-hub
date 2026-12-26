import { useState, useEffect, useCallback } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { useActiveBranch } from "@/hooks/useActiveBranch";
import { useNavigate } from "react-router-dom";
import { Loader2, Plus, Check, X, Bike, Inbox } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectGroup, SelectItem, SelectLabel,
  SelectTrigger, SelectValue,
} from "@/components/ui/select";

// Online orders from Swiggy / Zomato.
// - New orders arrive in aggregator_inbox (from the feed) and wait here.
//   Nothing reaches the kitchen until someone presses Accept.
// - Accept / Reject / Manual entry go through database functions, which create
//   the real order (with menu links, so stock is counted on completion).
// - After Accept the order is a normal order: the kitchen screen sees it too.

type Platform = "swiggy" | "zomato";

interface InboxItem { name: string; quantity: number; unit_price: number }
interface InboxOrder {
  id: string;
  platform: Platform;
  customer_name: string | null;
  items: InboxItem[];
  total: number;
  received_at: string;
}
interface ActiveOrder {
  id: string;
  order_number: number;
  order_source: Platform;
  status: string;
  customer_name: string | null;
  total: number;
  created_at: string;
  order_items: { item_name: string; quantity: number; unit_price: number; is_void: boolean | null }[];
}

const platformStyles = {
  swiggy: { bg: "bg-orange-500/10", text: "text-orange-600 dark:text-orange-400", border: "border-orange-500/30" },
  zomato: { bg: "bg-red-500/10", text: "text-red-600 dark:text-red-400", border: "border-red-500/30" },
};

const statusColors: Record<string, string> = {
  accepted: "bg-sky-500/10 text-sky-600",
  preparing: "bg-amber-500/10 text-amber-600",
  ready: "bg-emerald-500/10 text-emerald-600",
  completed: "bg-muted text-muted-foreground",
};

const NEXT_STATUS: Record<string, { to: string; label: string }> = {
  accepted: { to: "preparing", label: "Mark preparing" },
  preparing: { to: "ready", label: "Mark ready" },
  ready: { to: "completed", label: "Handed to rider" },
};

const REJECT_REASONS = ["Item out of stock", "Kitchen too busy", "Closing soon", "Other"];

const money = (n: number) => `₹${Number(n || 0).toFixed(0)}`;
const timeOf = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const errText = (e: unknown) =>
  (e as { message?: string })?.message || "Something went wrong. Please try again.";

const AggregatorOrdersPage = () => {
  const [rejecting, setRejecting] = useState<InboxOrder | null>(null);
  const [rejectReason, setRejectReason] = useState(REJECT_REASONS[0]);
  const [rejectOther, setRejectOther] = useState("");

  const [manualOpen, setManualOpen] = useState(false);
  const [manualPlatform, setManualPlatform] = useState<Platform>("swiggy");
  const [manualName, setManualName] = useState("");
  const [manualRef, setManualRef] = useState("");
  const [manualItems, setManualItems] = useState([{ menuItemId: "", qty: 1, price: 0 }]);
  const { toast } = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { branchId, loading: branchLoading, needsChoice } = useActiveBranch();

  // Every action on this screen needs a branch.
  const ensureBranch = (): boolean => {
    if (branchId) return true;
    if (needsChoice) {
      toast({
        title: "Choose a branch first",
        description: "You have more than one branch. Pick the branch you are working in, then try again.",
        variant: "destructive",
      });
      navigate(`/pos/start?next=${encodeURIComponent("/aggregator-orders")}`);
      return false;
    }
    toast({
      title: branchLoading ? "Still loading your branch" : "No branch available",
      description: branchLoading
        ? "Please try again in a moment."
        : "Your account has no active branch. Ask your admin to assign one.",
      variant: "destructive",
    });
    return false;
  };

  const refreshLists = useCallback((id: string) => {
    return queryClient.invalidateQueries({ queryKey: ["aggregator-orders", id] });
  }, [queryClient]);

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const today = startOfDay.toISOString();
  const orderCols =
    "id, order_number, order_source, status, customer_name, total, created_at, order_items(item_name, quantity, unit_price, is_void)";

  // Continue until empty, including when the server caps a response below our page size.
  const readRows = async <T,>(request: (from: number, to: number) => PromiseLike<{
    data: unknown[] | null; error: { message: string } | null;
  }>, maximum = Infinity): Promise<T[]> => {
    const rows: T[] = [];
    while (rows.length < maximum) {
      const { data, error } = await request(rows.length, Math.min(rows.length + 499, maximum - 1));
      if (error) throw error;
      if (!data?.length) break;
      rows.push(...data as T[]);
    }
    return rows;
  };

  const inboxQuery = useQuery({
    queryKey: ["aggregator-orders", branchId, "incoming"],
    enabled: !!branchId,
    queryFn: () => readRows<InboxOrder>((from, to) => supabase
      .from("aggregator_inbox")
      .select("id, platform, customer_name, items, total, received_at")
      .eq("branch_id", branchId!)
      .eq("status", "incoming")
      .order("received_at", { ascending: true }).order("id")
      .range(from, to)),
  });
  const activeQuery = useQuery({
    queryKey: ["aggregator-orders", branchId, "active"],
    enabled: !!branchId,
    queryFn: () => readRows<ActiveOrder>((from, to) => supabase
      .from("orders").select(orderCols)
      .eq("branch_id", branchId!)
      .eq("order_type", "online")
      .in("order_source", ["swiggy", "zomato"])
      .in("status", ["accepted", "preparing", "ready"])
      .order("created_at", { ascending: true }).order("id")
      .range(from, to)),
  });
  const doneQuery = useQuery({
    queryKey: ["aggregator-orders", branchId, "done", today],
    enabled: !!branchId,
    queryFn: () => readRows<ActiveOrder>((from, to) => supabase
      .from("orders").select(orderCols)
      .eq("branch_id", branchId!)
      .eq("order_type", "online")
      .in("order_source", ["swiggy", "zomato"])
      .eq("status", "completed")
      .gte("completed_at", today)
      .order("completed_at", { ascending: false }).order("id")
      .range(from, to).limit(20), 20),
  });
  const incoming = branchId ? inboxQuery.data ?? [] : [];
  const active = branchId ? activeQuery.data ?? [] : [];
  const doneToday = branchId ? doneQuery.data ?? [] : [];
  const loading = branchLoading || (!!branchId &&
    (inboxQuery.isLoading || activeQuery.isLoading || doneQuery.isLoading));

  const listError = inboxQuery.error || activeQuery.error || doneQuery.error;
  useEffect(() => {
    if (listError) toast({ title: "Could not load online orders", description: errText(listError), variant: "destructive" });
  }, [listError, toast]);

  // One unique subscription per mounted screen; bursts refresh the three lists once.
  useEffect(() => {
    if (!branchId) return;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => { void refreshLists(branchId); }, 100);
    };
    const channel = supabase
      .channel(`aggregator-orders-${branchId}-${crypto.randomUUID()}`)
      .on("postgres_changes",
        { event: "INSERT", schema: "public", table: "aggregator_inbox", filter: `branch_id=eq.${branchId}` },
        (payload) => {
          const p = payload.new;
          // Manual entries pass through the inbox already accepted: no popup for those.
          if (p?.status === "incoming" && p?.source === "feed") {
            toast({ title: `🔔 New ${String(p.platform).toUpperCase()} order!`,
              description: `${p.customer_name || "Customer"} · ${money(p.total)}` });
          }
          refresh();
        })
      .on("postgres_changes",
        { event: "UPDATE", schema: "public", table: "aggregator_inbox", filter: `branch_id=eq.${branchId}` }, refresh)
      .on("postgres_changes",
        { event: "*", schema: "public", table: "orders", filter: `branch_id=eq.${branchId}` }, refresh)
      .subscribe();
    return () => { clearTimeout(refreshTimer); void supabase.removeChannel(channel); };
  }, [branchId, refreshLists, toast]);

  // Menu reads only run while the dialog is open, with separate caches per branch.
  const menuQuery = useQuery({
    queryKey: ["aggregator-menu", branchId],
    enabled: manualOpen && !!branchId,
    queryFn: async () => {
      const [items, cats] = await Promise.all([
        readRows<{ id: string; name: string; selling_price: number; category_id: string | null }>((from, to) => supabase
          .from("menu_items").select("id, name, selling_price, category_id")
          .or(`branch_id.eq.${branchId},branch_id.is.null`)
          .eq("is_active", true).eq("is_available", true)
          .order("name").order("id").range(from, to)),
        readRows<{ id: string; name: string }>((from, to) => supabase
          .from("menu_categories").select("id, name")
          .or(`branch_id.eq.${branchId},branch_id.is.null`)
          .order("name").order("id").range(from, to)),
      ]);
      const catMap: Record<string, string> = {};
      cats.forEach((c) => (catMap[c.id] = c.name));
      const grouped: Record<string, { id: string; name: string; price: number }[]> = {};
      items.forEach((i) => {
        const cat = catMap[i.category_id || ""] || "Uncategorized";
        if (!grouped[cat]) grouped[cat] = [];
        grouped[cat].push({ id: i.id, name: i.name, price: Number(i.selling_price) });
      });
      return Object.entries(grouped).map(([category, items]) => ({ category, items }));
    },
  });
  const menuByCategory = branchId ? menuQuery.data ?? [] : [];
  useEffect(() => {
    if (manualOpen && menuQuery.error) toast({ title: "Could not load menu", description: errText(menuQuery.error), variant: "destructive" });
  }, [manualOpen, menuQuery.error, toast]);

  const acceptMutation = useMutation({
    mutationFn: async ({ id }: { id: string; branchId: string }) => {
      const { error } = await supabase.rpc("aggregator_accept", { p_inbox_id: id });
      if (error) throw error;
    },
    onSuccess: () => toast({ title: "Order accepted", description: "Sent to kitchen" }),
    onError: (error) => toast({ title: "Could not accept", description: errText(error), variant: "destructive" }),
    onSettled: (_data, _error, variables) => refreshLists(variables.branchId),
  });
  const rejectMutation = useMutation({
    mutationFn: async ({ id, reason }: { id: string; reason: string; branchId: string }) => {
      const { error } = await supabase.rpc("aggregator_reject", { p_inbox_id: id, p_reason: reason });
      if (error) throw error;
    },
    onSuccess: () => {
      toast({ title: "Order rejected" });
      setRejecting(null); setRejectOther(""); setRejectReason(REJECT_REASONS[0]);
    },
    onError: (error) => toast({ title: "Could not reject", description: errText(error), variant: "destructive" }),
    onSettled: (_data, _error, variables) => refreshLists(variables.branchId),
  });
  const moveMutation = useMutation({
    mutationFn: async ({ order, branchId: id }: { order: ActiveOrder; branchId: string }) => {
      const next = NEXT_STATUS[order.status];
      const now = new Date().toISOString();
      const update: Record<string, string> = { status: next.to, updated_at: now };
      if (next.to === "completed") update.completed_at = now;
      // Compare the current status so another screen cannot reopen a completed order.
      const { data, error } = await supabase.from("orders").update(update as any)
        .eq("branch_id", id).eq("id", order.id).eq("status", order.status as any).select("id");
      if (error) throw error;
      return data;
    },
    onSuccess: (data) => {
      if (!data?.length) toast({ title: "This order changed on another screen", description: "The list has been refreshed." });
    },
    onError: (error) => toast({ title: "Could not update the order", description: errText(error), variant: "destructive" }),
    onSettled: (_data, _error, variables) => refreshLists(variables.branchId),
  });
  const manualMutation = useMutation({
    mutationFn: async ({ p }: { p: {
      branch_id: string; platform: Platform; external_order_id: string | null; customer_name: string | null;
      items: { menu_item_id: string; quantity: number; unit_price: number }[];
    } }) => {
      const { error } = await supabase.rpc("aggregator_manual_order", { p });
      if (error) throw error;
    },
    onSuccess: (_data, { p }) => {
      toast({ title: `Manual ${p.platform} order added`, description: "Sent to kitchen" });
      setManualOpen(false); setManualName(""); setManualRef("");
      setManualItems([{ menuItemId: "", qty: 1, price: 0 }]);
    },
    onError: (error) => toast({ title: "Could not add the order", description: errText(error), variant: "destructive" }),
    onSettled: (_data, _error, { p }) => refreshLists(p.branch_id),
  });
  const isBusy = (id: string | undefined) => !!id && (
    (acceptMutation.isPending && acceptMutation.variables?.id === id) ||
    (rejectMutation.isPending && rejectMutation.variables?.id === id) ||
    (moveMutation.isPending && moveMutation.variables?.order.id === id) ||
    (id === "manual" && manualMutation.isPending)
  );

  const acceptOrder = (order: InboxOrder) => {
    if (!ensureBranch() || isBusy(order.id) || acceptMutation.isPending) return;
    acceptMutation.mutate({ id: order.id, branchId: branchId! });
  };
  const confirmReject = () => {
    if (!ensureBranch() || !rejecting || isBusy(rejecting.id) || rejectMutation.isPending) return;
    const reason = rejectReason === "Other" ? rejectOther.trim() : rejectReason;
    if (!reason) { toast({ title: "Please type a reason", variant: "destructive" }); return; }
    rejectMutation.mutate({ id: rejecting.id, reason, branchId: branchId! });
  };
  const moveOrder = (order: ActiveOrder) => {
    if (!ensureBranch() || !NEXT_STATUS[order.status] || isBusy(order.id) || moveMutation.isPending) return;
    moveMutation.mutate({ order, branchId: branchId! });
  };
  const addManualOrder = () => {
    if (!ensureBranch() || manualMutation.isPending) return;
    const valid = manualItems.filter((i) => i.menuItemId);
    if (!valid.length) { toast({ title: "Add at least one item", variant: "destructive" }); return; }
    manualMutation.mutate({ p: {
      branch_id: branchId!, platform: manualPlatform,
      external_order_id: manualRef.trim() || null, customer_name: manualName.trim() || null,
      items: valid.map((i) => ({ menu_item_id: i.menuItemId, quantity: i.qty, unit_price: i.price })),
    } });
  };

  const liveLines = (o: ActiveOrder) => (o.order_items || []).filter((i) => !i.is_void);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Aggregator Orders</h1>
          <p className="text-sm text-muted-foreground mt-1">Swiggy & Zomato order intake</p>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" disabled={manualMutation.isPending} onClick={() => { if (ensureBranch()) setManualOpen(true); }}>
            <Plus className="h-4 w-4 mr-1.5" /> Manual Entry
          </Button>
        </div>
      </div>

      {!branchId && (
        <p className="text-sm text-muted-foreground py-4 text-center">
          {needsChoice ? "Choose the branch you are working in to see its online orders." : "No branch available."}
        </p>
      )}

      {/* Incoming */}
      <div className="space-y-3">
        <h2 className="text-sm font-semibold text-foreground flex items-center gap-2">
          {incoming.length > 0
            ? <span className="h-2 w-2 rounded-full bg-primary animate-pulse" />
            : <Inbox className="h-4 w-4 text-muted-foreground" />}
          Incoming ({incoming.length})
        </h2>
        {incoming.length === 0 ? (
          <p className="text-sm text-muted-foreground py-2 text-center">No new online orders</p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {incoming.map((order) => {
              const ps = platformStyles[order.platform] || platformStyles.swiggy;
              return (
                <div key={order.id} className={`rounded-xl border-2 ${ps.border} ${ps.bg} p-4 animate-in fade-in`}>
                  <div className="flex items-center justify-between mb-2">
                    <span className={`text-xs font-bold uppercase ${ps.text}`}>{order.platform}</span>
                    <span className="text-xs text-muted-foreground">{timeOf(order.received_at)}</span>
                  </div>
                  <p className="font-semibold text-card-foreground text-sm">{order.customer_name || "Customer"}</p>
                  <div className="mt-2 space-y-0.5">
                    {(order.items || []).map((item, i) => (
                      <div key={i} className="flex justify-between text-xs">
                        <span className="text-muted-foreground">{item.quantity}× {item.name}</span>
                        <span className="font-mono">{money(item.unit_price * item.quantity)}</span>
                      </div>
                    ))}
                  </div>
                  <div className="flex items-center justify-between mt-3 pt-2 border-t border-border/30">
                    <span className="font-bold font-mono">{money(order.total)}</span>
                    <div className="flex gap-2">
                      <Button size="sm" variant="ghost" className="text-destructive h-8" disabled={isBusy(order.id)}
                        onClick={() => { if (ensureBranch()) setRejecting(order); }}>
                        <X className="h-3.5 w-3.5" />
                      </Button>
                      <Button size="sm" className="h-8 bg-emerald-600 hover:bg-emerald-700" disabled={isBusy(order.id) || acceptMutation.isPending}
                        onClick={() => acceptOrder(order)}>
                        {isBusy(order.id)
                          ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          : <><Check className="h-3.5 w-3.5 mr-1" /> Accept</>}
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Active */}
      <div className="space-y-3">
        <h2 className="text-sm font-semibold text-foreground">Active ({active.length})</h2>
        {active.length === 0 ? (
          <p className="text-sm text-muted-foreground py-4 text-center">No active aggregator orders</p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {active.map((order) => {
              const ps = platformStyles[order.order_source] || platformStyles.swiggy;
              const next = NEXT_STATUS[order.status];
              return (
                <div key={order.id} className="rounded-xl border border-border bg-card p-4">
                  <div className="flex items-center justify-between mb-2">
                    <div className="flex items-center gap-2">
                      <span className={`text-xs font-bold uppercase px-2 py-0.5 rounded-full ${ps.bg} ${ps.text}`}>{order.order_source}</span>
                      <span className={`text-[10px] font-semibold uppercase px-2 py-0.5 rounded-full ${statusColors[order.status] || "bg-muted text-muted-foreground"}`}>{order.status}</span>
                    </div>
                    <span className="text-xs text-muted-foreground">#{order.order_number}</span>
                  </div>
                  <p className="font-medium text-sm text-card-foreground">{order.customer_name || "Customer"}</p>
                  <div className="mt-2 space-y-0.5">
                    {liveLines(order).map((item, i) => (
                      <p key={i} className="text-xs text-muted-foreground">{item.quantity}× {item.item_name}</p>
                    ))}
                  </div>
                  <div className="flex items-center justify-between mt-3 pt-2 border-t border-border/50">
                    <span className="font-bold font-mono text-sm">{money(order.total)}</span>
                    {next && (
                      <Button size="sm" variant="outline" className="h-7 text-xs" disabled={isBusy(order.id) || moveMutation.isPending}
                        onClick={() => moveOrder(order)}>
                        {next.to === "completed" ? <><Bike className="h-3 w-3 mr-1" /> {next.label}</> : next.label}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Handed over today */}
      {doneToday.length > 0 && (
        <div className="space-y-3">
          <h2 className="text-sm font-semibold text-muted-foreground">Handed over today ({doneToday.length})</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {doneToday.map((order) => (
              <div key={order.id} className="rounded-xl border border-border/50 bg-muted/30 p-4 opacity-60">
                <div className="flex items-center gap-2 mb-1">
                  <span className="text-xs font-bold uppercase text-muted-foreground">{order.order_source}</span>
                  <Bike className="h-3.5 w-3.5 text-muted-foreground" />
                  <span className="text-xs text-muted-foreground">#{order.order_number}</span>
                </div>
                <p className="text-sm text-muted-foreground">{order.customer_name || "Customer"} · {money(order.total)}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Reject Dialog */}
      <Dialog open={!!rejecting} onOpenChange={(open) => { if (!open) setRejecting(null); }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Reject this order?</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <Select value={rejectReason} onValueChange={setRejectReason}>
              <SelectTrigger className="bg-secondary border-0 text-sm h-10">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {REJECT_REASONS.map((r) => <SelectItem key={r} value={r}>{r}</SelectItem>)}
              </SelectContent>
            </Select>
            {rejectReason === "Other" && (
              <input value={rejectOther} onChange={(e) => setRejectOther(e.target.value)} placeholder="Type the reason"
                className="w-full px-3 py-2 rounded-lg bg-secondary text-foreground text-sm outline-none placeholder:text-muted-foreground" />
            )}
            <div className="flex gap-2">
              <Button variant="outline" className="flex-1" onClick={() => setRejecting(null)}>Keep order</Button>
              <Button variant="destructive" className="flex-1" disabled={isBusy(rejecting?.id) || rejectMutation.isPending} onClick={confirmReject}>
                Reject
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Manual Entry Dialog */}
      <Dialog open={manualOpen} onOpenChange={setManualOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Manual Aggregator Order</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="flex gap-2">
              {(["swiggy", "zomato"] as const).map((p) => (
                <button key={p} onClick={() => setManualPlatform(p)}
                  className={`flex-1 py-2 rounded-lg text-sm font-bold uppercase transition-colors ${manualPlatform === p ? (p === "swiggy" ? "bg-orange-500 text-white" : "bg-red-500 text-white") : "bg-secondary text-muted-foreground"}`}>
                  {p}
                </button>
              ))}
            </div>
            <input value={manualName} onChange={(e) => setManualName(e.target.value)} placeholder="Customer Name"
              className="w-full px-3 py-2 rounded-lg bg-secondary text-foreground text-sm outline-none placeholder:text-muted-foreground" />
            <input value={manualRef} onChange={(e) => setManualRef(e.target.value)} placeholder="Platform order no. (optional)"
              className="w-full px-3 py-2 rounded-lg bg-secondary text-foreground text-sm outline-none placeholder:text-muted-foreground" />
            {manualItems.map((item, i) => (
              <div key={i} className="flex gap-2">
                <Select
                  value={item.menuItemId}
                  onValueChange={(val) => {
                    const picked = menuByCategory.flatMap((g) => g.items).find((m) => m.id === val);
                    const n = [...manualItems];
                    n[i] = { ...n[i], menuItemId: val, price: picked ? picked.price : n[i].price };
                    setManualItems(n);
                  }}
                >
                  <SelectTrigger className="flex-1 bg-secondary border-0 text-sm h-10">
                    <SelectValue placeholder="Select item" />
                  </SelectTrigger>
                  <SelectContent className="max-h-72">
                    {menuByCategory.length === 0 ? (
                      <div className="px-3 py-2 text-xs text-muted-foreground">Loading menu…</div>
                    ) : (
                      menuByCategory.map((group) => (
                        <SelectGroup key={group.category}>
                          <SelectLabel>{group.category}</SelectLabel>
                          {group.items.map((mi) => (
                            <SelectItem key={mi.id} value={mi.id}>
                              {mi.name} · ₹{mi.price}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      ))
                    )}
                  </SelectContent>
                </Select>
                <input type="number" min={1} step={1} value={item.qty}
                  onChange={(e) => { const n = [...manualItems]; n[i] = { ...n[i], qty: Math.max(1, Math.floor(+e.target.value || 1)) }; setManualItems(n); }}
                  className="w-14 px-2 py-2 rounded-lg bg-secondary text-foreground text-sm outline-none text-center" />
                <input type="number" min={0} value={item.price || ""}
                  onChange={(e) => { const n = [...manualItems]; n[i] = { ...n[i], price: Math.max(0, +e.target.value || 0) }; setManualItems(n); }}
                  placeholder="₹" className="w-20 px-2 py-2 rounded-lg bg-secondary text-foreground text-sm outline-none placeholder:text-muted-foreground" />
              </div>
            ))}
            <Button variant="ghost" size="sm" onClick={() => setManualItems([...manualItems, { menuItemId: "", qty: 1, price: 0 }])}>
              <Plus className="h-3.5 w-3.5 mr-1" /> Add Item
            </Button>
            <Button className="w-full" disabled={isBusy("manual")} onClick={addManualOrder}>
              {isBusy("manual") ? <Loader2 className="h-4 w-4 animate-spin" /> : "Add Order"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default AggregatorOrdersPage;
