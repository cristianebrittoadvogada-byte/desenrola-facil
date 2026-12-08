-- Apply after the migration. Use the reserved fictional number only.
begin;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
do $$
declare
  v_request uuid := gen_random_uuid();
  v_result jsonb;
  v_contact uuid;
begin
  if exists (select 1 from public.contacts where app_private.normalize_contact_phone(phone) = '12025550186') then
    raise exception 'Synthetic number already exists. No test data was written.';
  end if;
  v_result := public.capture_vivencia_interest(v_request,'TESTE TRANSACIONAL VIVÊNCIAS','+1 202-555-0186',
    'itaipava',null,'serra','fim-de-semana','quero-participar','instagram','destino',true);
  if v_result ->> 'accepted' <> 'true' then raise exception 'Lead not accepted'; end if;
  v_result := public.capture_vivencia_interest(v_request,'TESTE TRANSACIONAL VIVÊNCIAS','+1 202-555-0186',
    'itaipava',null,'serra','fim-de-semana','quero-participar','instagram','destino',true);
  if v_result ->> 'duplicate_request' <> 'true' then raise exception 'Retry was not deduplicated'; end if;
  select c.id into strict v_contact from public.contacts c where c.phone = '+12025550186' and not c.marketing_consent;
  if not exists (select 1 from public.vivencia_interests i join public.opportunities o on o.id=i.opportunity_id
    where i.contact_id=v_contact and i.destination='itaipava' and i.format='serra' and i.campaign='destino'
    and o.stage='new' and o.expected_value is null and o.next_follow_up_at is not null) then
    raise exception 'Segments or opportunity not persisted';
  end if;
  if (select count(*) from public.communication_consents where contact_id=v_contact and purpose='service') <> 1
    or (select count(*) from public.conversation_events where contact_id=v_contact and channel='site') <> 1 then
    raise exception 'Consent and timeline must be recorded exactly once';
  end if;
  if exists (select 1 from public.sales where contact_id=v_contact) then
    raise exception 'Lead intake must not create a sale';
  end if;
end;
$$;
rollback;
