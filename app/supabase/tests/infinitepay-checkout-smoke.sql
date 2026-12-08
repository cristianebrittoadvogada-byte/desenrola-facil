-- Run against a test database with migrations applied. No provider is contacted.
begin;
select set_config('request.jwt.claims','{"role":"service_role"}',true);
do $$
declare
  test_sale record;
  event_id text := repeat('c',64);
  request_id uuid := gen_random_uuid();
begin
  if exists (select 1 from public.contacts where phone='+12025550187' or email='teste-pagamento@example.invalid') then
    raise exception 'Synthetic test identity already exists';
  end if;
  select * into strict test_sale from public.create_infinitepay_public_sale(request_id,repeat('a',64),repeat('b',64),
    'Pedido de teste','teste-pagamento@example.invalid','+12025550187','2026-11-29-v1');
  if test_sale.amount <> 3000 or (select count(*) from public.mentorship_enrollments where sale_id=test_sale.sale_id) <> 1 then
    raise exception 'Expected one enrollment and a R$ 3000 checkout';
  end if;
  insert into public.integration_events(provider,external_event_id,event_type,processing_status)
  values ('infinitepay',event_id,'paid','received');
  perform public.reconcile_infinitepay_paid_payment(test_sale.session_id,event_id,'synthetic-transaction','pix',1);
  perform public.reconcile_infinitepay_paid_payment(test_sale.session_id,event_id,'synthetic-transaction','pix',1);
  if not exists (select 1 from public.sales where id=test_sale.sale_id and status='confirmed' and payment_method='pix')
    or not exists (select 1 from public.payment_sessions where id=test_sale.session_id and status='confirmed')
    or not exists (select 1 from public.mentorship_enrollments where sale_id=test_sale.sale_id and status='active')
    or (select count(*) from public.finance_entries where sale_id=test_sale.sale_id and status='pending' and amount=3000) <> 1 then
    raise exception 'Expected confirmed payment, active enrollment and a single unsettled receivable';
  end if;
end;
$$;
rollback;
