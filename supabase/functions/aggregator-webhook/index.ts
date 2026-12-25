import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";

// The door Swiggy/Zomato orders come in through (via Dyno).
// - Only messages carrying the webhook key are accepted.
// - Every message is stored exactly as received, before anything else.
// - Known formats are translated and handed to aggregator_ingest, which puts
//   the order in the inbox for staff (and ignores repeats of the same order).

const MAX_BODY_BYTES = 256 * 1024;

// Same CORS headers as this project's other Edge Functions.

const respond = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

// Compares the whole key every time, so the reply time gives nothing away.
const sameKey = (given: string, expected: string): boolean => {
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
};

// One translator per provider. Each turns that provider's message into the
// Blennix order format, or returns null for messages that are not new orders.
// "dyno" is added once real Dyno messages are available to write it from.
// deno-lint-ignore no-explicit-any
type Translator = (body: any) => Record<string, unknown> | null;
const TRANSLATORS: Record<string, Translator> = {
  blennix: (body) => body,
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") return respond(405, { ok: false, error: "POST only" });

  const expected = Deno.env.get("AGGREGATOR_WEBHOOK_SECRET") ?? "";
  if (expected.length < 24) {
    return respond(503, { ok: false, error: "not configured" });
  }

  const url = new URL(req.url);
  // Header only: a key in the address would be written into server logs.
  const given = req.headers.get("x-webhook-secret") ?? "";
  if (!sameKey(given, expected)) {
    return respond(401, { ok: false, error: "unauthorized" });
  }

  const raw = await req.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    return respond(413, { ok: false, error: "message too large" });
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return respond(400, { ok: false, error: "message is not JSON" });
  }

  const provider = (url.searchParams.get("provider") ?? "blennix").toLowerCase();
  if (!/^[a-z0-9_-]{1,40}$/.test(provider)) {
    return respond(400, { ok: false, error: "invalid provider" });
  }

  const admin = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

  const { data: logRow, error: logError } = await admin
    .from("aggregator_webhook_log")
    .insert({ provider, payload: body, result: "received" })
    .select("id")
    .single();
  if (logError || !logRow) {
    // Not stored means not safe to accept: the sender should try again.
    return respond(500, { ok: false, error: "could not store the message" });
  }

  const finish = async (result: string) => {
    await admin.from("aggregator_webhook_log").update({ result: result.slice(0, 500) }).eq("id", logRow.id);
  };

  // Only the dictionary's own entries count (not inherited names like "constructor").
  const translate = Object.hasOwn(TRANSLATORS, provider) ? TRANSLATORS[provider] : undefined;
  if (!translate) {
    await finish("stored - no translator for this provider yet");
    return respond(202, { ok: true, stored: true, processed: false });
  }

  // Translators expect one JSON object. Anything else is already stored above
  // (so it can be studied) but is not processed.
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    await finish("refused: message must be a JSON object");
    return respond(400, { ok: false, error: "message must be a JSON object" });
  }

  let order: Record<string, unknown> | null;
  try {
    order = translate(body);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await finish(`could not translate: ${msg}`);
    return respond(400, { ok: false, error: "could not read this message" });
  }
  if (!order) {
    await finish("ignored - not a new order");
    return respond(200, { ok: true, ignored: true });
  }

  const { data, error } = await admin.rpc("aggregator_ingest", { p: order });
  if (error) {
    // Our own checks (P0001) and bad numbers or dates in the message (22xxx)
    // mean the message itself is wrong: 400, the sender should not retry.
    // Anything else (timeout, connection) is temporary: 500, so it retries.
    const badMessage = error.code === "P0001" || String(error.code ?? "").startsWith("22");
    await finish(`${badMessage ? "refused" : "temporary error"}: ${error.message}`);
    return respond(badMessage ? 400 : 500, { ok: false, error: error.message });
  }

  const result = data as { ok?: boolean; duplicate?: boolean; reason?: string; inbox_id?: string };
  if (!result?.ok) {
    await finish(`not saved: ${result?.reason ?? "unknown"}`);
    return respond(422, { ok: false, error: result?.reason ?? "not saved" });
  }
  await finish(result.duplicate ? "duplicate - already in the inbox" : "saved to the inbox");
  return respond(200, { ok: true, duplicate: !!result.duplicate, inbox_id: result.inbox_id });
});
