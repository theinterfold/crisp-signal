/*
 * What the voting flows need to know about a held fee ticket, without the Aztec stack: `fee.ts` imports aztec.js, and the poll page (which
 * imports `vote.ts`) must not pull it in. `fee.ts` re-exports these.
 */

/** What the server signed: the ticket, its expiry and the gas limits the transaction must declare (the contract checks them). Decimal strings. */
export type Ticket = { ticketId: string; expiresAt: string; maxL2Gas: string; maxDaGas: string; signature: string }

/**
 * A ticket kept for a retry: the server hands a credential one ticket at a time (a second request while the first is unexpired and
 * unspent answers 429 "still valid"), so a retry after a failed attempt must use the ticket it already has.
 */
export type HeldTicket = { ticket?: Ticket }

/** A ticket is reused while it has at least this long to live: proving takes a minute or two and the transaction's expiry is the ticket's. */
const TICKET_MARGIN_SECONDS = 60

export const ticketLive = (ticket: Ticket, nowSeconds = Date.now() / 1000): boolean => Number(ticket.expiresAt) - nowSeconds > TICKET_MARGIN_SECONDS

/** The chain refused the transaction because its ticket was already spent (the ticket's nullifier exists). */
export const isTicketSpent = (error: unknown): boolean => error instanceof Error && /existing nullifier/i.test(error.message)
