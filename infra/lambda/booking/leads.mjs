// Lead linking: bookings <-> Amplify Quote records (the admin "Leads").
// The Quote table is written directly (same shape as quoteHandler.mjs saveToAmplifyTable).
// Status rules: only a lead in an EARLY status moves to CALL_STATUS; the status it had is
// stored on the booking (leadPrevStatus) and restored on cancel/re-link if still CALL_STATUS.
export const CALL_STATUS = 'call_scheduled';
export const EARLY_STATUSES = ['new', 'reviewed'];
const norm = (e) => String(e ?? '').trim().toLowerCase();
export function createLeadStore({ client, C, table }) {
  return {
    /** Most recent lead whose email matches (trim + case-insensitive). Paginated scan. */
    async findByEmail(email) {
      const want = norm(email); if (!want) return null;
      let best = null, ExclusiveStartKey;
      do {
        const r = await client.send(new C.ScanCommand({ TableName: table, ExclusiveStartKey,
          ProjectionExpression: 'id, email, #s, firstName, lastName, createdAt', ExpressionAttributeNames: { '#s': 'status' } }));
        for (const it of r.Items || []) {
          if (norm(it.email) !== want) continue;
          if (!best || String(it.createdAt || '') > String(best.createdAt || '')) best = it;
        }
        ExclusiveStartKey = r.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return best;
    },
    async get(id) {
      const r = await client.send(new C.GetCommand({ TableName: table, Key: { id } })); return r.Item || null;
    },
    async create(item) {
      await client.send(new C.PutCommand({ TableName: table, Item: item, ConditionExpression: 'attribute_not_exists(id)' }));
    },
    /** Set status only if it is currently `from`. Returns false when the condition fails. */
    async setStatus(id, from, to) {
      try {
        await client.send(new C.UpdateCommand({ TableName: table, Key: { id },
          UpdateExpression: 'SET #s = :to, updatedAt = :u', ConditionExpression: '#s = :from',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':to': to, ':from': from, ':u': new Date().toISOString() } }));
        return true;
      } catch (e) { if (e?.name === 'ConditionalCheckFailedException') return false; throw e; }
    },
  };
}
/** Same item shape as quoteHandler.mjs saveToAmplifyTable (digital branch), source 'booking'. */
export function leadItemFromBooking(b, id, status, nowIso) {
  const parts = String(b.name || '').trim().split(/\s+/);
  const firstName = parts.shift() || b.name; const lastName = parts.join(' ') || '-';
  return { id, __typename: 'Quote', serviceType: 'digital', status, firstName, lastName, email: b.email, phone: b.phone,
    organization: null, howHeard: null, aiAnalysis: null, source: 'booking', createdAt: nowIso, updatedAt: nowIso,
    digitalServices: [], projectDescription: null, hasExisting: null, existingUrl: null, pageCount: null, timeline: null,
    features: [], designDirection: null, referenceSites: null, digitalBudget: null, ongoingSupport: null,
    digitalNotes: b.note || null, currentWebsite: null, businessOffer: null, targetCustomers: null,
    preferredContact: null, bestCallTime: null };
}
export const leadName = (l) => [l.firstName, l.lastName].filter((x) => x && x !== '-').join(' ');
/**
 * Link a booking to a lead (statusValue null disables status changes). `lead` null creates one.
 * Returns the booking fields to persist: leadId, leadName, leadPrevStatus, leadStatusSet, leadCreated.
 */
export async function linkBookingToLead({ leads, booking, lead, statusValue, newId, nowIso }) {
  if (!lead) {
    const item = leadItemFromBooking(booking, newId, statusValue || 'new', nowIso);
    await leads.create(item);
    return { leadId: item.id, leadName: leadName(item), leadPrevStatus: 'new', leadStatusSet: !!statusValue, leadCreated: true };
  }
  let set = false, prev = null;
  if (statusValue && EARLY_STATUSES.includes(lead.status)) { prev = lead.status; set = await leads.setStatus(lead.id, prev, statusValue); }
  return { leadId: lead.id, leadName: leadName(lead), leadPrevStatus: set ? prev : null, leadStatusSet: set, leadCreated: false };
}
/** Restore the status the lead had before the call, only if it is still the call status. */
export async function revertLeadStatus({ leads, booking, statusValue }) {
  if (!leads || !booking.leadId || !booking.leadStatusSet || !statusValue || !booking.leadPrevStatus) return false;
  return leads.setStatus(booking.leadId, statusValue, booking.leadPrevStatus);
}
