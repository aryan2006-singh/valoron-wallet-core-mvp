-- Stripe refunds, disputes and failed/canceled deposits.
--
-- The ledger stays append-only: a refund or a dispute never edits or deletes
-- the original deposit's ledger entry. Each one adds a new transaction with
-- its own debit (or, when a dispute is won, a credit back). Only
-- transactions.status changes, which is the existing pattern
-- (confirm_withdrawal / reverse_withdrawal).
--
-- Every function here is service_role only (called by the webhook route) and
-- idempotent on a key derived from the Stripe object, so a replayed or
-- concurrently retried webhook cannot apply the same money movement twice.

alter table public.transactions drop constraint transactions_type_check;
alter table public.transactions add constraint transactions_type_check
  check (type in (
    'p2p_transfer','deposit','withdrawal','escrow_fund','escrow_release','escrow_refund',
    'deposit_refund','dispute_hold','dispute_release'
  ));

-- One row per Stripe refund total / dispute that touched a deposit. It keeps
-- what Stripe asked for (requested_cents) apart from what the ledger could
-- actually take (applied_cents): balances can't go negative, so if the user
-- already spent the deposit the difference is recorded as shortfall_cents for
-- manual recovery instead of failing the webhook forever.
create table public.deposit_adjustments (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('refund','dispute')),
  stripe_key text not null,
  stripe_payment_intent text not null,
  deposit_transaction_id uuid not null references public.transactions(id),
  account_id uuid not null references public.accounts(id),
  requested_cents bigint not null check (requested_cents > 0),
  applied_cents bigint not null check (applied_cents >= 0),
  shortfall_cents bigint not null check (shortfall_cents >= 0),
  ledger_transaction_id uuid references public.transactions(id),
  status text not null check (status in ('applied','held','won','lost')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  unique (kind, stripe_key),
  check (applied_cents + shortfall_cents = requested_cents)
);

alter table public.deposit_adjustments enable row level security;
-- No client policies or grants: only the service role reads it, and only the
-- SECURITY DEFINER functions below write it.
revoke all on public.deposit_adjustments from authenticated, anon;
grant select on public.deposit_adjustments to service_role;

create trigger audit_deposit_adjustments_change
  after insert or update on public.deposit_adjustments
  for each row execute function public.log_financial_mutation();

-- At most one failure/cancel audit row per PaymentIntent and action.
create unique index audit_log_deposit_outcome_once
  on public.audit_log (action, target_id)
  where action in ('deposit_failed','deposit_canceled');

-- ---------------------------------------------------------------------------
-- Shared: debit up to the available balance. Returns the amount debited.
-- Caller must already hold the account row lock.
-- ---------------------------------------------------------------------------
create function public.stripe_adjust_debit(
  p_account_id uuid,
  p_amount_cents bigint,
  p_type text,
  p_status text,
  p_stripe_reference text,
  p_idempotency_key text,
  out o_applied_cents bigint,
  out o_transaction_id uuid
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_balance bigint;
begin
  v_balance := public.escrow_account_balance(p_account_id);
  o_applied_cents := least(p_amount_cents, greatest(v_balance, 0));
  o_transaction_id := null;

  if o_applied_cents > 0 then
    insert into public.transactions (type, status, stripe_reference, idempotency_key)
    values (p_type, p_status, p_stripe_reference, p_idempotency_key)
    returning id into o_transaction_id;

    insert into public.ledger_entries (account_id, transaction_id, amount_cents, direction, balance_after_cents)
    values (p_account_id, o_transaction_id, o_applied_cents, 'debit', v_balance - o_applied_cents);
  end if;
end;
$$;
revoke all on function public.stripe_adjust_debit(uuid, bigint, text, text, text, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- record_deposit_refund: charge.refunded. Stripe sends the charge's running
-- amount_refunded, so the key is (charge, running total) and the amount to
-- debit is the increase over what earlier refund events already requested.
-- A replay, or an older event arriving late, debits nothing.
-- ---------------------------------------------------------------------------
create function public.record_deposit_refund(
  p_payment_intent_id text,
  p_charge_id text,
  p_total_refunded_cents bigint
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deposit_id uuid;
  v_account_id uuid;
  v_deposit_cents bigint;
  v_key text := p_charge_id || ':' || p_total_refunded_cents;
  v_prior bigint;
  v_requested bigint;
  v_applied bigint;
  v_txn uuid;
begin
  if p_total_refunded_cents <= 0 then
    raise exception 'refund amount must be positive' using errcode = '22023';
  end if;

  select t.id, le.account_id, le.amount_cents
  into v_deposit_id, v_account_id, v_deposit_cents
  from public.transactions t
  join public.ledger_entries le on le.transaction_id = t.id and le.direction = 'credit'
  where t.type = 'deposit' and t.stripe_reference = p_payment_intent_id
  limit 1;

  if v_deposit_id is null then
    return jsonb_build_object('status', 'no_deposit');
  end if;

  perform 1 from public.accounts where id = v_account_id for update;

  if exists (select 1 from public.deposit_adjustments where kind = 'refund' and stripe_key = v_key) then
    return jsonb_build_object('status', 'already_processed');
  end if;

  select coalesce(sum(requested_cents), 0) into v_prior
  from public.deposit_adjustments
  where kind = 'refund' and deposit_transaction_id = v_deposit_id;

  v_requested := least(p_total_refunded_cents, v_deposit_cents) - v_prior;
  if v_requested <= 0 then
    return jsonb_build_object('status', 'already_processed');
  end if;

  select o_applied_cents, o_transaction_id into v_applied, v_txn
  from public.stripe_adjust_debit(
    v_account_id, v_requested, 'deposit_refund', 'completed', p_charge_id, 'stripe_refund:' || v_key
  );

  insert into public.deposit_adjustments
    (kind, stripe_key, stripe_payment_intent, deposit_transaction_id, account_id,
     requested_cents, applied_cents, shortfall_cents, ledger_transaction_id, status, resolved_at)
  values
    ('refund', v_key, p_payment_intent_id, v_deposit_id, v_account_id,
     v_requested, v_applied, v_requested - v_applied, v_txn, 'applied', now());

  return jsonb_build_object(
    'status', 'refunded', 'transaction_id', v_txn,
    'applied_cents', v_applied, 'shortfall_cents', v_requested - v_applied
  );
end;
$$;
revoke execute on function public.record_deposit_refund(text, text, bigint) from public, anon, authenticated;
grant execute on function public.record_deposit_refund(text, text, bigint) to service_role;

-- ---------------------------------------------------------------------------
-- open_deposit_dispute: charge.dispute.created. Holds the disputed amount by
-- debiting it into a 'pending' dispute_hold transaction.
-- ---------------------------------------------------------------------------
create function public.open_deposit_dispute(
  p_payment_intent_id text,
  p_dispute_id text,
  p_amount_cents bigint
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deposit_id uuid;
  v_account_id uuid;
  v_deposit_cents bigint;
  v_requested bigint;
  v_applied bigint;
  v_txn uuid;
begin
  if p_amount_cents <= 0 then
    raise exception 'dispute amount must be positive' using errcode = '22023';
  end if;

  select t.id, le.account_id, le.amount_cents
  into v_deposit_id, v_account_id, v_deposit_cents
  from public.transactions t
  join public.ledger_entries le on le.transaction_id = t.id and le.direction = 'credit'
  where t.type = 'deposit' and t.stripe_reference = p_payment_intent_id
  limit 1;

  if v_deposit_id is null then
    return jsonb_build_object('status', 'no_deposit');
  end if;

  perform 1 from public.accounts where id = v_account_id for update;

  if exists (select 1 from public.deposit_adjustments where kind = 'dispute' and stripe_key = p_dispute_id) then
    return jsonb_build_object('status', 'already_processed');
  end if;

  v_requested := least(p_amount_cents, v_deposit_cents);

  select o_applied_cents, o_transaction_id into v_applied, v_txn
  from public.stripe_adjust_debit(
    v_account_id, v_requested, 'dispute_hold', 'pending', p_dispute_id, 'stripe_dispute_hold:' || p_dispute_id
  );

  insert into public.deposit_adjustments
    (kind, stripe_key, stripe_payment_intent, deposit_transaction_id, account_id,
     requested_cents, applied_cents, shortfall_cents, ledger_transaction_id, status)
  values
    ('dispute', p_dispute_id, p_payment_intent_id, v_deposit_id, v_account_id,
     v_requested, v_applied, v_requested - v_applied, v_txn, 'held');

  return jsonb_build_object(
    'status', 'held', 'transaction_id', v_txn,
    'applied_cents', v_applied, 'shortfall_cents', v_requested - v_applied
  );
end;
$$;
revoke execute on function public.open_deposit_dispute(text, text, bigint) from public, anon, authenticated;
grant execute on function public.open_deposit_dispute(text, text, bigint) to service_role;

-- ---------------------------------------------------------------------------
-- close_deposit_dispute: charge.dispute.closed.
--   won / warning_closed -> credit the held amount back (new dispute_release
--                           transaction), hold marked 'reversed'.
--   lost                 -> hold becomes final, marked 'completed'.
-- If the .created event never arrived, the hold is opened first.
-- ---------------------------------------------------------------------------
create function public.close_deposit_dispute(
  p_payment_intent_id text,
  p_dispute_id text,
  p_amount_cents bigint,
  p_outcome text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_adj public.deposit_adjustments%rowtype;
  v_won boolean;
  v_balance bigint;
  v_release uuid;
  v_opened jsonb;
begin
  if p_outcome not in ('won','lost','warning_closed') then
    raise exception 'unknown dispute outcome %', p_outcome using errcode = '22023';
  end if;
  v_won := p_outcome <> 'lost';

  select * into v_adj from public.deposit_adjustments where kind = 'dispute' and stripe_key = p_dispute_id;
  if v_adj.id is null then
    v_opened := public.open_deposit_dispute(p_payment_intent_id, p_dispute_id, p_amount_cents);
    if v_opened ->> 'status' = 'no_deposit' then
      return v_opened;
    end if;
  end if;

  -- Lock the account, then re-read the row under the lock so two concurrent
  -- closes serialize and only the first one resolves it.
  perform 1 from public.accounts a
  join public.deposit_adjustments d on d.account_id = a.id
  where d.kind = 'dispute' and d.stripe_key = p_dispute_id
  for update of a;

  select * into v_adj from public.deposit_adjustments where kind = 'dispute' and stripe_key = p_dispute_id;
  if v_adj.status <> 'held' then
    return jsonb_build_object('status', 'already_processed', 'outcome', v_adj.status);
  end if;

  if v_won then
    if v_adj.applied_cents > 0 then
      v_balance := public.escrow_account_balance(v_adj.account_id);

      insert into public.transactions (type, status, stripe_reference, idempotency_key)
      values ('dispute_release', 'completed', p_dispute_id, 'stripe_dispute_release:' || p_dispute_id)
      returning id into v_release;

      insert into public.ledger_entries (account_id, transaction_id, amount_cents, direction, balance_after_cents)
      values (v_adj.account_id, v_release, v_adj.applied_cents, 'credit', v_balance + v_adj.applied_cents);

      update public.transactions set status = 'reversed', updated_at = now()
      where id = v_adj.ledger_transaction_id;
    end if;
    update public.deposit_adjustments set status = 'won', resolved_at = now() where id = v_adj.id;
  else
    if v_adj.ledger_transaction_id is not null then
      update public.transactions set status = 'completed', updated_at = now()
      where id = v_adj.ledger_transaction_id;
    end if;
    update public.deposit_adjustments set status = 'lost', resolved_at = now() where id = v_adj.id;
  end if;

  return jsonb_build_object(
    'status', case when v_won then 'won' else 'lost' end,
    'released_cents', case when v_won then v_adj.applied_cents else 0 end,
    'transaction_id', v_release
  );
end;
$$;
revoke execute on function public.close_deposit_dispute(text, text, bigint, text) from public, anon, authenticated;
grant execute on function public.close_deposit_dispute(text, text, bigint, text) to service_role;

-- ---------------------------------------------------------------------------
-- record_deposit_outcome: payment_intent.payment_failed / .canceled. No money
-- moved (deposits are only credited on success), so this only leaves one
-- audit row per PaymentIntent and outcome.
-- ---------------------------------------------------------------------------
create function public.record_deposit_outcome(
  p_payment_intent_id text,
  p_account_id uuid,
  p_outcome text,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_action text;
begin
  if p_outcome not in ('failed','canceled') then
    raise exception 'unknown deposit outcome %', p_outcome using errcode = '22023';
  end if;
  v_action := 'deposit_' || p_outcome;

  insert into public.audit_log (action, target_table, target_id, metadata)
  values (v_action, 'stripe_payment_intents', p_payment_intent_id,
          jsonb_build_object('account_id', p_account_id, 'reason', p_reason))
  on conflict (action, target_id) where action in ('deposit_failed','deposit_canceled') do nothing;

  if not found then
    return jsonb_build_object('status', 'already_processed');
  end if;
  return jsonb_build_object('status', 'recorded');
end;
$$;
revoke execute on function public.record_deposit_outcome(text, uuid, text, text) from public, anon, authenticated;
grant execute on function public.record_deposit_outcome(text, uuid, text, text) to service_role;
