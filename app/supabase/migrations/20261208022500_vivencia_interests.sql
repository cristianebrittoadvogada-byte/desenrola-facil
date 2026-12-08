begin;

insert into public.products (code,name,category,price,delivery_mode,format,active)
values ('vivencias-lista-interesse','Vivências Desenrola Fácil — lista de interesse',
  'vivencia',0,'presencial','Captação, sem oferta aberta',false)
on conflict (code) do nothing;

create table public.vivencia_interests (
  contact_id uuid primary key references public.contacts(id) on delete cascade,
  opportunity_id uuid not null references public.opportunities(id) on delete cascade,
  destination text not null check (destination in ('petropolis','itaipava','angra','mangaratiba','rio-claro','barra','outro','flexivel')),
  destination_suggestion text check (char_length(destination_suggestion) between 2 and 70 and destination_suggestion !~ '[[:cntrl:]]'),
  format text not null check (format in ('um-dia','serra','mar','intimista','tres-dias','flexivel')),
  availability text not null check (availability in ('sabado','domingo','fim-de-semana','dia-util','flexivel')),
  intent text not null check (intent in ('quero-participar','depende-investimento','acompanhar')),
  source text not null check (source in ('instagram','whatsapp','site','indicacao','direto')),
  campaign text not null check (campaign in ('destino','fora-do-automatico','formatos','proximo-destino','lista','direto')),
  updated_at timestamptz not null default now(),
  check ((destination = 'outro') = (destination_suggestion is not null))
);

alter table public.vivencia_interests enable row level security;
revoke all on public.vivencia_interests from public, anon, authenticated;
grant select on public.vivencia_interests to authenticated;
create policy vivencia_interests_read_commercial on public.vivencia_interests for select to authenticated
using (app_private.has_any_role(array['owner','admin','commercial']));

create function public.capture_vivencia_interest(
  p_request_id uuid, p_name text, p_phone text, p_destination text, p_destination_suggestion text,
  p_format text, p_availability text, p_intent text, p_source text, p_campaign text, p_consent boolean
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_phone text := app_private.normalize_contact_phone(p_phone);
  v_name text := btrim(coalesce(p_name,''));
  v_contact_id uuid;
  v_opportunity_id uuid;
  v_product_id uuid;
  v_receipt_rows integer;
begin
  if coalesce(auth.jwt() ->> 'role','') <> 'service_role' or p_consent is distinct from true then
    raise exception 'consent_or_service_role_required' using errcode = '42501';
  end if;
  if p_request_id is null or v_phone is null or length(v_name) not between 2 and 160 or v_name ~ '[[:cntrl:]]' then
    raise exception 'invalid_interest' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(v_phone,0));
  insert into app_private.public_lead_receipts(request_id)
  values (p_request_id) on conflict (request_id) do nothing;
  get diagnostics v_receipt_rows = row_count;
  if v_receipt_rows = 0 then
    return jsonb_build_object('accepted',true,'duplicate_request',true);
  end if;

  select id into v_product_id from public.products where code = 'vivencias-lista-interesse';
  select id into v_contact_id from public.contacts
    where app_private.normalize_contact_phone(phone) = v_phone
    order by created_at asc limit 1 for update;
  if v_contact_id is null then
    insert into public.contacts(full_name,phone,source,lifecycle_stage,interest_code,marketing_consent)
    values (v_name,'+' || v_phone,'vivencias:' || p_source,'lead','vivencias-lista-interesse',false)
    returning id into v_contact_id;
  end if;

  update app_private.public_lead_receipts set contact_id = v_contact_id where request_id = p_request_id;
  select id into v_opportunity_id from public.opportunities
    where contact_id = v_contact_id and product_id = v_product_id and stage not in ('won','lost')
    order by created_at desc limit 1 for update;
  if v_opportunity_id is null then
    insert into public.opportunities(contact_id,product_id,stage,next_follow_up_at)
    values (v_contact_id,v_product_id,
      case when p_intent = 'acompanhar' then 'nurture' else 'new' end,
      case when p_intent <> 'acompanhar' then now() + interval '1 day' end)
    returning id into v_opportunity_id;
  elsif p_intent <> 'acompanhar' then
    update public.opportunities set
      stage = case when stage = 'nurture' then 'new' else stage end,
      next_follow_up_at = coalesce(next_follow_up_at, now() + interval '1 day')
    where id = v_opportunity_id;
  end if;

  insert into public.vivencia_interests(contact_id,opportunity_id,destination,destination_suggestion,format,availability,intent,source,campaign)
  values (v_contact_id,v_opportunity_id,p_destination,p_destination_suggestion,p_format,p_availability,p_intent,p_source,p_campaign)
  on conflict (contact_id) do update set opportunity_id=excluded.opportunity_id,
    destination=excluded.destination,destination_suggestion=excluded.destination_suggestion,
    format=excluded.format,availability=excluded.availability,intent=excluded.intent,
    source=excluded.source,campaign=excluded.campaign,updated_at=now();

  insert into public.communication_consents(contact_id,channel,purpose,state,source,evidence_reference)
  values (v_contact_id,'whatsapp','service','granted','vivencias:' || p_source,
    'vivencia_interest_form:v1:' || p_request_id::text);

  insert into public.conversation_events(contact_id,channel,direction,body,external_event_id)
  values (v_contact_id,'site','inbound',
    concat_ws(' · ', 'Vivências Desenrola Fácil', 'Destino: ' || p_destination,
      p_destination_suggestion, 'Formato: ' || p_format, 'Disponibilidade: ' || p_availability,
      'Interesse: ' || p_intent, 'Origem: ' || p_source, 'Campanha: ' || p_campaign),
    'vivencias:' || p_request_id::text);
  return jsonb_build_object('accepted',true);
end;
$$;

revoke all on function public.capture_vivencia_interest(uuid,text,text,text,text,text,text,text,text,text,boolean)
from public, anon, authenticated;
grant execute on function public.capture_vivencia_interest(uuid,text,text,text,text,text,text,text,text,text,boolean)
to service_role;

commit;
