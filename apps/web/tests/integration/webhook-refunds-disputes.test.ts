import { describe, it, expect } from 'vitest'
import { POST } from '@/app/api/webhooks/stripe/route'
import { stripe } from '@/lib/stripe/client'
import { createAdminClient } from '@/lib/supabase/admin'
import { createVerifiedUser } from './helpers/create-verified-user'

const admin = createAdminClient()

let seq = 0
function uid(prefix: string) {
  seq += 1
  return `${prefix}_${Date.now()}_${seq}_${Math.random().toString(36).slice(2, 8)}`
}

function signedEvent(eventId: string, type: string, object: Record<string, unknown>) {
  const body = JSON.stringify({ id: eventId, type, data: { object } })
  const signature = stripe.webhooks.generateTestHeaderString({
    payload: body,
    secret: process.env.STRIPE_WEBHOOK_SECRET!,
  })
  return new Request('http://localhost/api/webhooks/stripe', {
    method: 'POST',
    headers: {
      'stripe-signature': signature,
      'content-type': 'application/json',
    },
    body,
  })
}

async function balance(accountId: string) {
  const { data } = await admin
    .from('ledger_entries')
    .select('balance_after_cents')
    .eq('account_id', accountId)
    .order('id', { ascending: false })
    .limit(1)
  return data?.[0]?.balance_after_cents ?? 0
}

async function entries(accountId: string) {
  const { data } = await admin
    .from('ledger_entries')
    .select('id, amount_cents, direction, transaction_id, transactions(type, status)')
    .eq('account_id', accountId)
    .order('id', { ascending: true })
  return data ?? []
}

/** Creates a user and credits a deposit through the real webhook path. */
async function depositedUser(prefix: string, amountCents: number) {
  const user = await createVerifiedUser(prefix)
  const paymentIntentId = uid('pi_test')
  const res = await POST(
    signedEvent(uid('evt_dep'), 'payment_intent.succeeded', {
      id: paymentIntentId,
      amount: amountCents,
      metadata: { account_id: user.accountId, idempotency_key: uid('deposit') },
    })
  )
  expect(res.status).toBe(200)
  expect(await balance(user.accountId)).toBe(amountCents)
  return { ...user, paymentIntentId, chargeId: uid('ch_test') }
}

function refundEvent(eventId: string, chargeId: string, paymentIntentId: string, amountRefunded: number) {
  return signedEvent(eventId, 'charge.refunded', {
    id: chargeId,
    payment_intent: paymentIntentId,
    amount_refunded: amountRefunded,
  })
}

function disputeEvent(
  eventId: string,
  type: 'charge.dispute.created' | 'charge.dispute.closed',
  disputeId: string,
  chargeId: string,
  paymentIntentId: string,
  amount: number,
  status: string
) {
  return signedEvent(eventId, type, {
    id: disputeId,
    charge: chargeId,
    payment_intent: paymentIntentId,
    amount,
    status,
  })
}

describe('payment_intent.payment_failed / canceled', () => {
  it('records one audit row per PaymentIntent, even when replayed or redelivered', async () => {
    const user = await createVerifiedUser('deposit-failed')
    const paymentIntentId = uid('pi_test')
    const object = {
      id: paymentIntentId,
      amount: 2000,
      metadata: { account_id: user.accountId },
      last_payment_error: { code: 'card_declined', type: 'card_error' },
    }
    const eventId = uid('evt_fail')

    const first = await POST(signedEvent(eventId, 'payment_intent.payment_failed', object))
    const replay = await POST(signedEvent(eventId, 'payment_intent.payment_failed', object))
    // A second, distinct event for the same intent (Stripe can resend under a new id).
    const redelivered = await POST(signedEvent(uid('evt_fail'), 'payment_intent.payment_failed', object))

    expect(first.status).toBe(200)
    expect((await replay.json()).deduped).toBe(true)
    expect(redelivered.status).toBe(200)

    const { data } = await admin
      .from('audit_log')
      .select('action, metadata')
      .eq('action', 'deposit_failed')
      .eq('target_id', paymentIntentId)
    expect(data).toHaveLength(1)
    expect((data![0].metadata as { reason: string }).reason).toBe('card_declined')
    expect(await balance(user.accountId)).toBe(0)
  })

  it('records a canceled deposit without moving money', async () => {
    const user = await createVerifiedUser('deposit-canceled')
    const paymentIntentId = uid('pi_test')
    const res = await POST(
      signedEvent(uid('evt_cancel'), 'payment_intent.canceled', {
        id: paymentIntentId,
        amount: 2000,
        metadata: { account_id: user.accountId },
        cancellation_reason: 'abandoned',
      })
    )
    expect(res.status).toBe(200)

    const { data } = await admin
      .from('audit_log')
      .select('id')
      .eq('action', 'deposit_canceled')
      .eq('target_id', paymentIntentId)
    expect(data).toHaveLength(1)
    expect(await entries(user.accountId)).toHaveLength(0)
  })
})

describe('charge.refunded', () => {
  it('debits a full refund with a new entry, leaves the deposit entry untouched, and applies once', async () => {
    const user = await depositedUser('refund-full', 5000)
    const [depositEntry] = await entries(user.accountId)
    const eventId = uid('evt_refund')

    const first = await POST(refundEvent(eventId, user.chargeId, user.paymentIntentId, 5000))
    const replay = await POST(refundEvent(eventId, user.chargeId, user.paymentIntentId, 5000))
    const redelivered = await POST(refundEvent(uid('evt_refund'), user.chargeId, user.paymentIntentId, 5000))

    expect(first.status).toBe(200)
    expect((await replay.json()).deduped).toBe(true)
    expect(redelivered.status).toBe(200)

    const all = await entries(user.accountId)
    expect(all).toHaveLength(2)
    expect(all[0]).toEqual(depositEntry)
    expect(all[1]).toMatchObject({
      amount_cents: 5000,
      direction: 'debit',
      transactions: { type: 'deposit_refund', status: 'completed' },
    })
    expect(await balance(user.accountId)).toBe(0)
  })

  it('debits only the increase for successive partial refunds, and ignores a late older event', async () => {
    const user = await depositedUser('refund-partial', 5000)

    expect((await POST(refundEvent(uid('evt_r'), user.chargeId, user.paymentIntentId, 1000))).status).toBe(
      200
    )
    expect((await POST(refundEvent(uid('evt_r'), user.chargeId, user.paymentIntentId, 2500))).status).toBe(
      200
    )
    // Older total delivered late, under a new event id.
    expect((await POST(refundEvent(uid('evt_r'), user.chargeId, user.paymentIntentId, 1000))).status).toBe(
      200
    )

    const debits = (await entries(user.accountId))
      .filter((e) => e.direction === 'debit')
      .map((e) => e.amount_cents)
    expect(debits).toEqual([1000, 1500])
    expect(await balance(user.accountId)).toBe(2500)
  })

  it('never takes the balance negative: records a shortfall when the deposit was already spent', async () => {
    const user = await depositedUser('refund-shortfall', 5000)
    const { error } = await user.client.rpc('record_withdrawal', {
      p_amount_cents: 4000,
      p_idempotency_key: uid('wd'),
    })
    expect(error).toBeNull()

    const res = await POST(refundEvent(uid('evt_refund'), user.chargeId, user.paymentIntentId, 5000))
    expect(res.status).toBe(200)
    expect(await balance(user.accountId)).toBe(0)

    const { data } = await admin
      .from('deposit_adjustments')
      .select('requested_cents, applied_cents, shortfall_cents')
      .eq('account_id', user.accountId)
      .single()
    expect(data).toEqual({
      requested_cents: 5000,
      applied_cents: 1000,
      shortfall_cents: 4000,
    })
  })

  it('ignores a refund for a charge that never credited the ledger', async () => {
    const res = await POST(refundEvent(uid('evt_refund'), uid('ch_test'), uid('pi_unknown'), 1000))
    expect(res.status).toBe(200)
  })
})

describe('charge.dispute.created / closed', () => {
  it('holds the disputed amount once, then releases it once when the dispute is won', async () => {
    const user = await depositedUser('dispute-won', 6000)
    const disputeId = uid('dp_test')
    const createdId = uid('evt_dc')

    const created = await POST(
      disputeEvent(
        createdId,
        'charge.dispute.created',
        disputeId,
        user.chargeId,
        user.paymentIntentId,
        6000,
        'needs_response'
      )
    )
    const createdReplay = await POST(
      disputeEvent(
        createdId,
        'charge.dispute.created',
        disputeId,
        user.chargeId,
        user.paymentIntentId,
        6000,
        'needs_response'
      )
    )
    const createdRedelivered = await POST(
      disputeEvent(
        uid('evt_dc'),
        'charge.dispute.created',
        disputeId,
        user.chargeId,
        user.paymentIntentId,
        6000,
        'needs_response'
      )
    )
    expect(created.status).toBe(200)
    expect((await createdReplay.json()).deduped).toBe(true)
    expect(createdRedelivered.status).toBe(200)
    expect(await balance(user.accountId)).toBe(0)

    const closedId = uid('evt_dx')
    const closed = await POST(
      disputeEvent(
        closedId,
        'charge.dispute.closed',
        disputeId,
        user.chargeId,
        user.paymentIntentId,
        6000,
        'won'
      )
    )
    const closedReplay = await POST(
      disputeEvent(
        closedId,
        'charge.dispute.closed',
        disputeId,
        user.chargeId,
        user.paymentIntentId,
        6000,
        'won'
      )
    )
    const closedRedelivered = await POST(
      disputeEvent(
        uid('evt_dx'),
        'charge.dispute.closed',
        disputeId,
        user.chargeId,
        user.paymentIntentId,
        6000,
        'won'
      )
    )
    expect(closed.status).toBe(200)
    expect((await closedReplay.json()).deduped).toBe(true)
    expect(closedRedelivered.status).toBe(200)

    const all = await entries(user.accountId)
    expect(
      all.map((e) => [
        e.direction,
        e.amount_cents,
        e.transactions as unknown as { type: string; status: string },
      ])
    ).toEqual([
      ['credit', 6000, { type: 'deposit', status: 'completed' }],
      ['debit', 6000, { type: 'dispute_hold', status: 'reversed' }],
      ['credit', 6000, { type: 'dispute_release', status: 'completed' }],
    ])
    expect(await balance(user.accountId)).toBe(6000)
  })

  it('keeps the hold as final when the dispute is lost', async () => {
    const user = await depositedUser('dispute-lost', 3000)
    const disputeId = uid('dp_test')

    await POST(
      disputeEvent(
        uid('evt_dc'),
        'charge.dispute.created',
        disputeId,
        user.chargeId,
        user.paymentIntentId,
        3000,
        'needs_response'
      )
    )
    const closed = await POST(
      disputeEvent(
        uid('evt_dx'),
        'charge.dispute.closed',
        disputeId,
        user.chargeId,
        user.paymentIntentId,
        3000,
        'lost'
      )
    )
    expect(closed.status).toBe(200)

    const all = await entries(user.accountId)
    expect(all).toHaveLength(2)
    expect(all[1]).toMatchObject({
      direction: 'debit',
      amount_cents: 3000,
      transactions: { type: 'dispute_hold', status: 'completed' },
    })
    expect(await balance(user.accountId)).toBe(0)

    const { data } = await admin
      .from('deposit_adjustments')
      .select('status')
      .eq('stripe_key', disputeId)
      .single()
    expect(data?.status).toBe('lost')
  })

  it('opens the hold itself if .closed arrives without a .created', async () => {
    const user = await depositedUser('dispute-closed-only', 2000)
    const res = await POST(
      disputeEvent(
        uid('evt_dx'),
        'charge.dispute.closed',
        uid('dp_test'),
        user.chargeId,
        user.paymentIntentId,
        2000,
        'lost'
      )
    )
    expect(res.status).toBe(200)
    expect(await balance(user.accountId)).toBe(0)
  })

  it('retries a failed handler instead of deduping it away', async () => {
    const user = await depositedUser('dispute-retry', 2000)
    const disputeId = uid('dp_test')
    const eventId = uid('evt_dx')

    // An outcome the RPC rejects makes the handler fail with a 500 ...
    const failed = await POST(
      disputeEvent(
        eventId,
        'charge.dispute.closed',
        disputeId,
        user.chargeId,
        user.paymentIntentId,
        2000,
        'bogus'
      )
    )
    expect(failed.status).toBe(500)
    const { data: recorded } = await admin.from('webhook_events').select('id').eq('id', eventId).maybeSingle()
    expect(recorded).toBeNull()

    // ... and Stripe's retry of the same event id is processed, not skipped.
    const retried = await POST(
      disputeEvent(
        eventId,
        'charge.dispute.closed',
        disputeId,
        user.chargeId,
        user.paymentIntentId,
        2000,
        'lost'
      )
    )
    expect(retried.status).toBe(200)
    expect((await retried.json()).deduped).toBeUndefined()
    expect(await balance(user.accountId)).toBe(0)
  })
})

describe('row-level security on the new table and functions', () => {
  it('blocks end users from reading adjustments or calling the new RPCs', async () => {
    const user = await depositedUser('dispute-rls', 1000)

    const { data: rows } = await user.client.from('deposit_adjustments').select('id')
    expect(rows ?? []).toHaveLength(0)

    const { error } = await user.client.rpc('record_deposit_refund', {
      p_payment_intent_id: user.paymentIntentId,
      p_charge_id: user.chargeId,
      p_total_refunded_cents: 1000,
    })
    expect(error).not.toBeNull()
    expect(await balance(user.accountId)).toBe(1000)
  })
})
