import { createClient } from "@supabase/supabase-js";

const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const apiKey = Deno.env.get("INFINITEPAY_API_KEY") ?? "";
const handle = (Deno.env.get("INFINITEPAY_HANDLE") ?? "").replace(/^\$/, "").trim();
const database = supabaseUrl && serviceRoleKey
  ? createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } })
  : null;

type PaymentEvent = { orderNsu: string; transactionNsu: string; slug: string; eventType: string };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function sha256Hex(value: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function normalizeEvent(payload: Record<string, unknown>): PaymentEvent | null {
  const orderNsu = typeof payload.order_nsu === "string" ? payload.order_nsu.trim() : "";
  const transactionNsu = typeof payload.transaction_nsu === "string" ? payload.transaction_nsu.trim() : "";
  const slugValue = payload.invoice_slug ?? payload.slug;
  const slug = typeof slugValue === "string" ? slugValue.trim() : "";
  const eventType = typeof payload.event === "string" ? payload.event.trim().toLowerCase() : "paid";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderNsu)) return null;
  if (!transactionNsu || transactionNsu.length > 200 || !slug || slug.length > 200) return null;
  if (!/^[a-z_]{3,40}$/.test(eventType)) return null;
  return { orderNsu, transactionNsu, slug, eventType };
}

async function markRetrying(eventId: string, attempts: number) {
  await database.from("integration_events").update({
    processing_status: "retrying",
    attempts: Math.min(Math.max(attempts, 1), 32767),
    safe_error_code: "payment_reconciliation_pending",
  }).eq("provider", "infinitepay").eq("external_event_id", eventId);
}

Deno.serve(async (request) => {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!database || !apiKey || !handle) return json({ error: "infinitepay_webhook_not_configured" }, 503);
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return json({ error: "json_required" }, 415);

  let payload: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > 65_536) return json({ error: "request_too_large" }, 413);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "invalid_payload" }, 400);
    payload = parsed;
  } catch { return json({ error: "invalid_json" }, 400); }

  const event = normalizeEvent(payload);
  if (!event) return json({ error: "invalid_payment_event" }, 400);
  if (!(["paid", "settled", "payment_update"].includes(event.eventType))) {
    return json({ received: true, ignored: true });
  }

  const { data: session, error: sessionError } = await database.from("payment_sessions")
    .select("id,sale_id,checkout_request_id,amount,status")
    .eq("provider", "infinitepay").eq("checkout_request_id", event.orderNsu).maybeSingle();
  if (sessionError) return json({ error: "payment_session_lookup_failed" }, 503);
  if (!session) return json({ received: true, ignored: true });

  // InfinitePay webhooks are unsigned. Authenticate the payment with the
  // provider before writing an event or changing any CRM record.
  let checkResponse: Response;
  try {
    checkResponse = await fetch("https://api.checkout.infinitepay.io/payment_check", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey },
      body: JSON.stringify({
        handle,
        order_nsu: event.orderNsu,
        transaction_nsu: event.transactionNsu,
        slug: event.slug,
      }),
      signal: AbortSignal.timeout(8000),
    });
  } catch { return json({ error: "provider_check_unavailable" }, 503); }
  if (!checkResponse.ok) return json({ error: "provider_check_unavailable" }, 503);
  const check = await checkResponse.json().catch(() => null) as Record<string, unknown> | null;
  if (!check || check.success !== true || check.paid !== true) {
    return event.eventType === "paid" || event.eventType === "settled" || event.eventType === "payment_update"
      ? json({ error: "payment_not_confirmed_by_provider" }, 503)
      : json({ received: true, ignored: true });
  }
  const amountCents = Number(check.amount);
  const expectedCents = Math.round(Number(session.amount) * 100);
  if (!Number.isSafeInteger(amountCents) || amountCents !== expectedCents) {
    return json({ error: "payment_amount_mismatch" }, 400);
  }
  const captureMethod = check.capture_method === "pix" ? "pix" : check.capture_method === "credit_card" ? "card" : null;
  const installments = Number(check.installments);
  if (!captureMethod || !Number.isInteger(installments) || installments < 1 || installments > 12) {
    return json({ error: "payment_details_invalid" }, 400);
  }

  const eventId = await sha256Hex(`${event.orderNsu}:${event.transactionNsu}:${event.slug}:${event.eventType}`);
  const inserted = await database.from("integration_events").insert({
    provider: "infinitepay",
    external_event_id: eventId,
    event_type: event.eventType.slice(0, 100),
    processing_status: "received",
    event_hash: eventId,
  }).select("id,attempts,processing_status").maybeSingle();
  let attempts = 0;
  if (inserted.error?.code === "23505") {
    const { data: existing, error } = await database.from("integration_events")
      .select("id,attempts,processing_status")
      .eq("provider", "infinitepay").eq("external_event_id", eventId).maybeSingle();
    if (error || !existing) return json({ error: "event_lookup_failed" }, 503);
    if (["processed", "ignored"].includes(existing.processing_status)) return json({ received: true, duplicate: true });
    attempts = Number(existing.attempts) || 0;
  } else if (inserted.error || !inserted.data) {
    return json({ error: "event_persistence_failed" }, 503);
  }

  const { error: reconciliationError } = await database.rpc("reconcile_infinitepay_paid_payment", {
    p_session_id: session.id,
    p_event_id: eventId,
    p_transaction_nsu: event.transactionNsu,
    p_capture_method: captureMethod,
    p_installments: installments,
  });
  if (reconciliationError) {
    await markRetrying(eventId, attempts + 1);
    return json({ error: "payment_reconciliation_pending" }, 503);
  }
  return json({ received: true, processed: true });
});
