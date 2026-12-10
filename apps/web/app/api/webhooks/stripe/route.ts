import { NextResponse } from 'next/server'
import * as Sentry from '@sentry/nextjs'
import { stripe } from '@/lib/stripe/client'
import { createAdminClient } from '@/lib/supabase/admin'
import { logger } from '@/lib/logger'
import type Stripe from 'stripe'
import type { Json } from '@/types/supabase'

async function handleIdentityVerified(admin: ReturnType<typeof createAdminClient>, event: Stripe.Event) {
  const session = event.data.object as Stripe.Identity.VerificationSession
  const userId = session.metadata?.user_id
  if (!userId) return
  await admin.from('profiles').update({ kyc_status: 'verified' }).eq('id', userId)
}

async function handleIdentityRequiresInput(admin: ReturnType<typeof createAdminClient>, event: Stripe.Event) {
  const session = event.data.object as Stripe.Identity.VerificationSession
  const userId = session.metadata?.user_id
  if (!userId) return
  await admin.from('profiles').update({ kyc_status: 'rejected' }).eq('id', userId)
}

async function handleDepositSucceeded(admin: ReturnType<typeof createAdminClient>, event: Stripe.Event) {
  const paymentIntent = event.data.object as Stripe.PaymentIntent
  const accountId = paymentIntent.metadata?.account_id
  const idempotencyKey = paymentIntent.metadata?.idempotency_key
  if (!accountId || !idempotencyKey) return

  await admin.rpc('record_deposit', {
    p_account_id: accountId,
    p_amount_cents: paymentIntent.amount,
    p_stripe_reference: paymentIntent.id,
    p_idempotency_key: idempotencyKey,
  })
}

async function handlePayoutPaid(admin: ReturnType<typeof createAdminClient>, event: Stripe.Event) {
  const payout = event.data.object as Stripe.Payout
  const transactionId = payout.metadata?.transaction_id
  if (!transactionId) return
  await admin.rpc('confirm_withdrawal', {
    p_transaction_id: transactionId,
    p_stripe_reference: payout.id,
  })
}

async function handlePayoutFailed(admin: ReturnType<typeof createAdminClient>, event: Stripe.Event) {
  const payout = event.data.object as Stripe.Payout
  const transactionId = payout.metadata?.transaction_id
  if (!transactionId) return
  await admin.rpc('reverse_withdrawal', {
    p_transaction_id: transactionId,
    p_reason: 'stripe_payout_failed',
  })
}

type Admin = ReturnType<typeof createAdminClient>

function idOf(ref: string | { id: string } | null | undefined): string | null {
  if (!ref) return null
  return typeof ref === 'string' ? ref : ref.id
}

// Supabase RPC errors come back as values, not throws. Throw them so the
// route answers 500 and Stripe retries.
function unwrap<T>({ data, error }: { data: T; error: unknown }): T {
  if (error) throw error
  return data
}

async function handleDepositNotCompleted(admin: Admin, event: Stripe.Event, outcome: 'failed' | 'canceled') {
  const paymentIntent = event.data.object as Stripe.PaymentIntent
  const accountId = paymentIntent.metadata?.account_id
  if (!accountId) return
  const reason =
    outcome === 'failed'
      ? (paymentIntent.last_payment_error?.code ?? paymentIntent.last_payment_error?.type ?? 'payment_failed')
      : (paymentIntent.cancellation_reason ?? 'canceled')
  const result = unwrap(
    await admin.rpc('record_deposit_outcome', {
      p_payment_intent_id: paymentIntent.id,
      p_account_id: accountId,
      p_outcome: outcome,
      p_reason: reason,
    })
  )
  logger.info(
    {
      eventId: event.id,
      paymentIntent: paymentIntent.id,
      outcome,
      reason,
      result,
    },
    'stripe webhook: deposit not completed'
  )
}

async function handleChargeRefunded(admin: Admin, event: Stripe.Event) {
  const charge = event.data.object as Stripe.Charge
  const paymentIntentId = idOf(charge.payment_intent)
  if (!paymentIntentId || charge.amount_refunded <= 0) return
  const result = unwrap(
    await admin.rpc('record_deposit_refund', {
      p_payment_intent_id: paymentIntentId,
      p_charge_id: charge.id,
      p_total_refunded_cents: charge.amount_refunded,
    })
  )
  logger.info({ eventId: event.id, charge: charge.id, result }, 'stripe webhook: deposit refunded')
}

async function handleDisputeCreated(admin: Admin, event: Stripe.Event) {
  const dispute = event.data.object as Stripe.Dispute
  const paymentIntentId = idOf(dispute.payment_intent)
  if (!paymentIntentId) return
  const result = unwrap(
    await admin.rpc('open_deposit_dispute', {
      p_payment_intent_id: paymentIntentId,
      p_dispute_id: dispute.id,
      p_amount_cents: dispute.amount,
    })
  )
  logger.warn(
    { eventId: event.id, dispute: dispute.id, result },
    'stripe webhook: deposit disputed, funds held'
  )
}

async function handleDisputeClosed(admin: Admin, event: Stripe.Event) {
  const dispute = event.data.object as Stripe.Dispute
  const paymentIntentId = idOf(dispute.payment_intent)
  if (!paymentIntentId) return
  const result = unwrap(
    await admin.rpc('close_deposit_dispute', {
      p_payment_intent_id: paymentIntentId,
      p_dispute_id: dispute.id,
      p_amount_cents: dispute.amount,
      p_outcome: dispute.status,
    })
  )
  logger.info(
    { eventId: event.id, dispute: dispute.id, outcome: dispute.status, result },
    'stripe webhook: dispute closed'
  )
}

export async function POST(request: Request) {
  const body = await request.text()
  const signature = request.headers.get('stripe-signature')

  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(body, signature ?? '', process.env.STRIPE_WEBHOOK_SECRET!)
  } catch (err) {
    logger.warn({ err }, 'stripe webhook: invalid signature')
    Sentry.captureException(err)
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }

  // SECURITY: this is the one file in the app allowed to hold the
  // service-role key — see Global Constraints in this plan's header.
  const admin = createAdminClient()

  // Dedupe on the event id. The event is recorded only after its handler
  // succeeds: recording it first meant a handler that failed once (500) was
  // then skipped as "already processed" on Stripe's retry, and its money
  // movement was lost. Two copies of the same event arriving at once are
  // still safe, because every handler's RPC is idempotent on its own key.
  const { data: seen, error: seenError } = await admin
    .from('webhook_events')
    .select('id')
    .eq('id', event.id)
    .maybeSingle()

  if (seenError) {
    logger.error({ err: seenError, eventId: event.id }, 'stripe webhook: failed to check event')
    Sentry.captureException(seenError)
    return NextResponse.json({ error: 'Failed to check webhook event' }, { status: 500 })
  }
  if (seen) {
    // Already processed this event id — Stripe retries are expected.
    logger.info({ eventId: event.id, type: event.type }, 'stripe webhook: deduped replayed event')
    return NextResponse.json({ received: true, deduped: true })
  }

  logger.info({ eventId: event.id, type: event.type }, 'stripe webhook: processing event')

  try {
    switch (event.type) {
      case 'identity.verification_session.verified':
        await handleIdentityVerified(admin, event)
        break
      case 'identity.verification_session.requires_input':
        await handleIdentityRequiresInput(admin, event)
        break
      case 'payment_intent.succeeded':
        await handleDepositSucceeded(admin, event)
        break
      case 'payout.paid':
        await handlePayoutPaid(admin, event)
        break
      case 'payout.failed':
        await handlePayoutFailed(admin, event)
        break
      case 'payment_intent.payment_failed':
        await handleDepositNotCompleted(admin, event, 'failed')
        break
      case 'payment_intent.canceled':
        await handleDepositNotCompleted(admin, event, 'canceled')
        break
      case 'charge.refunded':
        await handleChargeRefunded(admin, event)
        break
      case 'charge.dispute.created':
        await handleDisputeCreated(admin, event)
        break
      case 'charge.dispute.closed':
        await handleDisputeClosed(admin, event)
        break
      default:
        break
    }
  } catch (err) {
    logger.error({ err, eventId: event.id, type: event.type }, 'stripe webhook: handler failed')
    Sentry.captureException(err)
    return NextResponse.json({ error: 'Webhook handler failed' }, { status: 500 })
  }

  const { error: recordError } = await admin.from('webhook_events').insert({
    id: event.id,
    type: event.type,
    payload: event as unknown as Json,
  })

  if (recordError && recordError.code !== '23505') {
    // The handler already ran; a retry is safe because handlers are
    // idempotent, so answer 500 and let Stripe redeliver.
    logger.error({ err: recordError, eventId: event.id }, 'stripe webhook: failed to record event')
    Sentry.captureException(recordError)
    return NextResponse.json({ error: 'Failed to record webhook event' }, { status: 500 })
  }

  return NextResponse.json({ received: true })
}
