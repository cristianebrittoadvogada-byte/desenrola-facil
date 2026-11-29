begin;

-- The provider sends unsigned webhooks, so each event is reconciled against
-- InfinitePay's payment_check endpoint before a CRM sale can be confirmed.
alter table public.payment_sessions
  drop constraint if exists payment_sessions_provider_check;
alter table public.payment_sessions
  add constraint payment_sessions_provider_check
  check (provider in ('asaas','infinitepay'));

alter table public.integration_events
  drop constraint if exists integration_events_provider_check;
alter table public.integration_events
  add constraint integration_events_provider_check
  check (provider in ('whatsapp_cloud','instagram_graph','asaas','infinitepay'));

alter table public.payment_sessions
  add column if not exists checkout_payload_hash text,
  add column if not exists checkout_notice_version text;
alter table public.payment_sessions
  drop constraint if exists payment_sessions_checkout_payload_hash_check;
alter table public.payment_sessions
  add constraint payment_sessions_checkout_payload_hash_check
  check (checkout_payload_hash is null or checkout_payload_hash ~ '^[0-9a-f]{64}$');

create table if not exists app_private.infinitepay_checkout_rate_limits (
  ip_hash text primary key check (ip_hash ~ '^[0-9a-f]{64}$'),
  window_started_at timestamptz not null default now(),
  attempts integer not null default 0 check (attempts >= 0),
  updated_at timestamptz not null default now()
);

create or replace function public.create_infinitepay_public_sale(
  p_request_id uuid,
  p_request_hash text,
  p_ip_hash text,
  p_full_name text,
  p_email text,
  p_phone text,
  p_notice_version text
)
returns table(sale_id uuid, session_id uuid, amount numeric, product_name text, expires_at timestamptz, reused boolean)
language plpgsql security definer set search_path = ''
as $$
declare
  actor_role text := coalesce(auth.jwt() ->> 'role','');
  request_session public.payment_sessions%rowtype;
  product_row public.products%rowtype;
  contact_uuid uuid;
  opportunity_uuid uuid;
  new_sale public.sales%rowtype;
  normalized_name text := btrim(coalesce(p_full_name,''));
  normalized_email text := lower(btrim(coalesce(p_email,'')));
  normalized_phone text := btrim(coalesce(p_phone,''));
  phone_digits text;
  attempts_now integer;
begin
  if actor_role <> 'service_role' then
    raise exception 'Checkout creation is server-only' using errcode = '42501';
  end if;
  if p_request_id is null
     or p_request_hash is null or p_request_hash !~ '^[0-9a-f]{64}$'
     or p_ip_hash is null or p_ip_hash !~ '^[0-9a-f]{64}$'
     or p_notice_version is distinct from '2026-11-29-v1'
     or length(normalized_name) not between 2 and 160
     or length(normalized_email) > 320
     or normalized_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
     or length(normalized_phone) > 40 then
    raise exception 'Invalid checkout details' using errcode = '22023';
  end if;

  phone_digits := regexp_replace(normalized_phone,'[^0-9]','','g');
  if length(phone_digits) not between 10 and 15 then
    raise exception 'Invalid phone number' using errcode = '22023';
  end if;
  if left(normalized_phone,1) <> '+' then
    normalized_phone := case when left(phone_digits,2)='55' and length(phone_digits) in (12,13)
      then '+' || phone_digits else '+55' || phone_digits end;
  else
    normalized_phone := '+' || phone_digits;
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_request_id::text,0));
  select * into request_session
    from public.payment_sessions ps
    where ps.checkout_request_id=p_request_id
    for update;
  if found then
    if request_session.provider <> 'infinitepay'
       or request_session.checkout_payload_hash is distinct from p_request_hash then
      raise exception 'Checkout request id conflict' using errcode = '23505';
    end if;
    return query
      select request_session.sale_id,request_session.id,request_session.amount,
        (select p.name from public.products p join public.sales s on s.product_id=p.id where s.id=request_session.sale_id),
        request_session.expires_at,true;
    return;
  end if;

  delete from app_private.infinitepay_checkout_rate_limits
    where updated_at < now() - interval '24 hours';

  insert into app_private.infinitepay_checkout_rate_limits(ip_hash,window_started_at,attempts,updated_at)
  values (p_ip_hash,now(),1,now())
  on conflict (ip_hash) do update set
    attempts = case when app_private.infinitepay_checkout_rate_limits.window_started_at < now() - interval '15 minutes'
      then 1 else app_private.infinitepay_checkout_rate_limits.attempts + 1 end,
    window_started_at = case when app_private.infinitepay_checkout_rate_limits.window_started_at < now() - interval '15 minutes'
      then now() else app_private.infinitepay_checkout_rate_limits.window_started_at end,
    updated_at = now()
  returning attempts into attempts_now;
  if attempts_now > 5 then
    raise exception 'Checkout rate limited' using errcode = 'P0001';
  end if;

  select * into product_row
    from public.products p
    where p.code='mentoria-desenrola-facil' and p.active=true
    for share;
  if not found then
    raise exception 'Active mentorship product unavailable' using errcode = '22023';
  end if;

  select c.id into contact_uuid
    from public.contacts c
    where lower(coalesce(c.email,''))=normalized_email
       or regexp_replace(coalesce(c.phone,''),'[^0-9]','','g')=phone_digits
    order by (lower(coalesce(c.email,''))=normalized_email) desc,c.created_at desc
    limit 1;
  if contact_uuid is null then
    insert into public.contacts(full_name,email,phone,source,lifecycle_stage,marketing_consent)
    values (normalized_name,normalized_email,normalized_phone,'website_checkout','lead',false)
    returning id into contact_uuid;
  end if;

  select o.id into opportunity_uuid
    from public.opportunities o
    where o.contact_id=contact_uuid and o.product_id=product_row.id
      and o.stage not in ('won','lost')
    order by o.created_at desc
    limit 1;
  if opportunity_uuid is null then
    insert into public.opportunities(contact_id,product_id,stage,expected_value)
    values (contact_uuid,product_row.id,'offer_presented',product_row.price)
    returning id into opportunity_uuid;
  end if;

  insert into public.sales(contact_id,product_id,opportunity_id,status,amount)
  values (contact_uuid,product_row.id,opportunity_uuid,'pending',product_row.price)
  returning * into new_sale;
  insert into public.mentorship_enrollments(sale_id,contact_id,product_id,status)
  values (new_sale.id,contact_uuid,product_row.id,'pending_payment');
  insert into public.finance_entries(sale_id,entry_type,status,description,amount,due_at,category)
  values (new_sale.id,'income','pending','Venda ' || new_sale.id::text || ' — ' || product_row.name,
    new_sale.amount,current_date,'sales');
  insert into public.payment_sessions(sale_id,provider,checkout_request_id,checkout_payload_hash,
    checkout_notice_version,status,amount,currency,expires_at)
  values (new_sale.id,'infinitepay',p_request_id,p_request_hash,p_notice_version,'pending',
    new_sale.amount,'BRL',now()+interval '30 days')
  returning id into session_id;

  return query select new_sale.id,session_id,new_sale.amount,product_row.name,now()+interval '30 days',false;
end
$$;

revoke all on function public.create_infinitepay_public_sale(uuid,text,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.create_infinitepay_public_sale(uuid,text,text,text,text,text,text) to service_role;

create or replace function public.reconcile_infinitepay_paid_payment(
  p_session_id uuid,
  p_event_id text,
  p_transaction_nsu text,
  p_capture_method text,
  p_installments integer
)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  actor_role text := coalesce(auth.jwt() ->> 'role','');
  session_row public.payment_sessions%rowtype;
  event_row public.integration_events%rowtype;
begin
  if actor_role <> 'service_role' then
    raise exception 'Payment reconciliation is server-only' using errcode = '42501';
  end if;
  if p_session_id is null
     or p_event_id is null or length(p_event_id) <> 64 or p_event_id !~ '^[0-9a-f]{64}$'
     or p_transaction_nsu is null or length(btrim(p_transaction_nsu)) not between 1 and 200
     or p_capture_method is null or p_capture_method not in ('pix','card')
     or p_installments is null or p_installments not between 1 and 12 then
    raise exception 'Invalid InfinitePay payment confirmation' using errcode = '22023';
  end if;

  select * into session_row
    from public.payment_sessions ps
    where ps.id=p_session_id and ps.provider='infinitepay'
    for update;
  if not found then
    raise exception 'InfinitePay session not found' using errcode = '22023';
  end if;
  select * into event_row
    from public.integration_events ie
    where ie.provider='infinitepay' and ie.external_event_id=p_event_id
    for update;
  if not found then
    raise exception 'Verified InfinitePay event not found' using errcode = '22023';
  end if;
  if session_row.status in ('cancelled','refunded','failed') then
    raise exception 'Inactive payment session cannot be confirmed' using errcode = '22023';
  end if;

  update public.sales
    set payment_method=p_capture_method, installments=p_installments
    where id=session_row.sale_id and status in ('pending','confirmed');
  if not found then
    raise exception 'Sale cannot be confirmed' using errcode = '22023';
  end if;
  perform public.confirm_sale_receipt(
    session_row.sale_id,
    'infinitepay:' || btrim(p_transaction_nsu),
    false
  );
  update public.opportunities o
    set stage='won', next_follow_up_at=null, lost_reason=null
    where o.id=(select s.opportunity_id from public.sales s where s.id=session_row.sale_id);
  update public.contacts c
    set lifecycle_stage='customer'
    where c.id=(select s.contact_id from public.sales s where s.id=session_row.sale_id);
  update public.finance_entries
    set payment_method=p_capture_method
    where sale_id=session_row.sale_id and entry_type='income';
  update public.payment_sessions
    set status='confirmed', external_charge_id=btrim(p_transaction_nsu)
    where id=session_row.id;
  update public.integration_events
    set processing_status='processed', attempts=1, processed_at=now(), safe_error_code=null
    where id=event_row.id;
end
$$;

revoke all on function public.reconcile_infinitepay_paid_payment(uuid,text,text,text,integer) from public,anon,authenticated;
grant execute on function public.reconcile_infinitepay_paid_payment(uuid,text,text,text,integer) to service_role;

revoke all on table app_private.infinitepay_checkout_rate_limits from public,anon,authenticated;

commit;
