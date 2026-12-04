// Personal booking links. A link carries a token; only sha256(token) is stored (ACE-Booking pk TOKEN#<hash>).
// token = HMAC-SHA256(BOOKING_TOKEN_SECRET, 'ace-booking-link:' + leadId) in base64url (256 bits, 43 chars).
// Deriving it from the lead id lets the admin "Copy booking link" reuse a lead's link without storing the token.
// quoteHandler.mjs (createBookingLink) uses the same derivation; keep them in sync.
import { createHmac, createHash } from 'node:crypto';

export const BOOK_URL = 'https://atlantacreativeexchange.com/book.html#t=';
export const deriveToken = (secret, leadId) => createHmac('sha256', secret).update('ace-booking-link:' + leadId).digest('base64url');
export const hashToken = (token) => createHash('sha256').update(String(token)).digest('hex');
export const isTokenShape = (t) => typeof t === 'string' && /^[A-Za-z0-9_-]{43}$/.test(t);
export const bookingUrl = (token) => BOOK_URL + token;
