// DynamoDB access for call booking (single table, pk/sk strings).
//   CONFIG/template          weekly hours + settings
//   BLOCK/SLOT#<iso>         blocked slot      BLOCK/DAY#<YYYY-MM-DD>  blocked day
//   EXTRA/<iso>              hand-added slot
//   CELL/<iso 5-min>         lock cell: a booking owns 35 minutes (30 call + 5 buffer)
//   BOOKING/<startIso>#<id>  booking record
//   RL#<hash>/<hourKey>      rate-limit counter (TTL attribute `ttl`)
//   TOKEN#<sha256>/lead      personal booking link: leadId + prefill; bookingId/bookingStart while booked
// Double-booking is prevented by one TransactWrite that puts the booking and
// every cell with attribute_not_exists(sk); if any cell exists the whole write fails.
export class SlotTakenError extends Error { constructor() { super('slot_taken'); this.name = 'SlotTakenError'; } }

export async function loadSdk() {
  const [{ DynamoDBClient }, lib] = await Promise.all([import('@aws-sdk/client-dynamodb'), import('@aws-sdk/lib-dynamodb')]);
  const { DynamoDBDocumentClient, ...C } = lib;
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' }));
  return { client, C };
}

export function createStore({ client, C, table }) {
  const T = table;
  const q = async (pk, extra = {}) => {
    const items = []; let ExclusiveStartKey;
    do {
      const r = await client.send(new C.QueryCommand({ TableName: T, ExpressionAttributeNames: { '#pk': 'pk', ...(extra.cond ? { '#sk': 'sk' } : {}) },
        ExpressionAttributeValues: { ':pk': pk, ...(extra.values || {}) },
        KeyConditionExpression: '#pk = :pk' + (extra.cond ? ' AND ' + extra.cond : ''), ExclusiveStartKey }));
      items.push(...(r.Items || [])); ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  };
  return {
    async getConfig() { const r = await client.send(new C.GetCommand({ TableName: T, Key: { pk: 'CONFIG', sk: 'template' } })); return r.Item?.config || null; },
    async putConfig(config) { await client.send(new C.PutCommand({ TableName: T, Item: { pk: 'CONFIG', sk: 'template', config } })); },
    async listBlocks() {
      const items = await q('BLOCK');
      return { slots: new Set(items.filter((i) => i.sk.startsWith('SLOT#')).map((i) => i.sk.slice(5))),
        days: new Set(items.filter((i) => i.sk.startsWith('DAY#')).map((i) => i.sk.slice(4))) };
    },
    async setBlock(sk, on) {
      if (on) await client.send(new C.PutCommand({ TableName: T, Item: { pk: 'BLOCK', sk } }));
      else await client.send(new C.DeleteCommand({ TableName: T, Key: { pk: 'BLOCK', sk } }));
    },
    async listExtras() { return (await q('EXTRA')).map((i) => i.sk); },
    async setExtra(start, on) {
      if (on) await client.send(new C.PutCommand({ TableName: T, Item: { pk: 'EXTRA', sk: start } }));
      else await client.send(new C.DeleteCommand({ TableName: T, Key: { pk: 'EXTRA', sk: start } }));
    },
    async lockedCells(fromIso, toIso) {
      return new Set((await q('CELL', { cond: '#sk BETWEEN :a AND :b', values: { ':a': fromIso, ':b': toIso } })).map((i) => i.sk));
    },
    /** Atomically create the booking and lock all cells. Throws SlotTakenError if any cell is taken. */
    async reserve(booking, cells) {
      const items = [{ Put: { TableName: T, Item: { pk: 'BOOKING', sk: `${booking.start}#${booking.id}`, ...booking, status: 'confirmed' },
          ConditionExpression: 'attribute_not_exists(sk)' } },
        ...cells.map((c) => ({ Put: { TableName: T, Item: { pk: 'CELL', sk: c, bookingId: booking.id },
          ConditionExpression: 'attribute_not_exists(sk)' } }))];
      try { await client.send(new C.TransactWriteCommand({ TransactItems: items })); }
      catch (e) { if (e?.name === 'TransactionCanceledException') throw new SlotTakenError(); throw e; }
    },
    async listBookings(fromIso) {
      return q('BOOKING', { cond: '#sk >= :f', values: { ':f': fromIso } });
    },
    async getBooking(start, id) {
      const r = await client.send(new C.GetCommand({ TableName: T, Key: { pk: 'BOOKING', sk: `${start}#${id}` } })); return r.Item || null;
    },
    async updateBooking(start, id, fields) {
      const names = {}, values = {}; const sets = [];
      Object.entries(fields).forEach(([k, v], i) => { names[`#f${i}`] = k; values[`:v${i}`] = v; sets.push(`#f${i} = :v${i}`); });
      await client.send(new C.UpdateCommand({ TableName: T, Key: { pk: 'BOOKING', sk: `${start}#${id}` },
        UpdateExpression: 'SET ' + sets.join(', '), ExpressionAttributeNames: names, ExpressionAttributeValues: values }));
    },
    /** Mark cancelled and free the cells in one transaction (fails if already cancelled). */
    async cancel(start, id, cells) {
      try {
        await client.send(new C.TransactWriteCommand({ TransactItems: [
          { Update: { TableName: T, Key: { pk: 'BOOKING', sk: `${start}#${id}` }, UpdateExpression: 'SET #s = :c, cancelledAt = :t',
              ConditionExpression: '#s = :ok', ExpressionAttributeNames: { '#s': 'status' },
              ExpressionAttributeValues: { ':c': 'cancelled', ':ok': 'confirmed', ':t': new Date().toISOString() } } },
          ...cells.map((c) => ({ Delete: { TableName: T, Key: { pk: 'CELL', sk: c } } })),
        ] }));
      } catch (e) { if (e?.name === 'TransactionCanceledException') return false; throw e; }
      return true;
    },
    // --- personal booking links: TOKEN#<sha256(token)> / lead ---
    async getToken(hash) {
      const r = await client.send(new C.GetCommand({ TableName: T, Key: { pk: `TOKEN#${hash}`, sk: 'lead' } })); return r.Item || null;
    },
    /** Create the token record unless it exists. Returns true when created, false when it already existed. */
    async putToken(hash, fields) {
      try {
        await client.send(new C.PutCommand({ TableName: T, Item: { pk: `TOKEN#${hash}`, sk: 'lead', ...fields }, ConditionExpression: 'attribute_not_exists(pk)' }));
        return true;
      } catch (e) { if (e?.name === 'ConditionalCheckFailedException') return false; throw e; }
    },
    /** Mark the link as used by a booking. False if it is missing or already holds a booking. */
    async claimToken(hash, bookingId, start) {
      try {
        await client.send(new C.UpdateCommand({ TableName: T, Key: { pk: `TOKEN#${hash}`, sk: 'lead' },
          UpdateExpression: 'SET #bid = :b, #bst = :s', ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(#bid)',
          ExpressionAttributeNames: { '#bid': 'bookingId', '#bst': 'bookingStart' }, ExpressionAttributeValues: { ':b': bookingId, ':s': start } }));
        return true;
      } catch (e) { if (e?.name === 'ConditionalCheckFailedException') return false; throw e; }
    },
    /** Free the link again, only if it still points at this booking. */
    async releaseToken(hash, bookingId) {
      try {
        await client.send(new C.UpdateCommand({ TableName: T, Key: { pk: `TOKEN#${hash}`, sk: 'lead' },
          UpdateExpression: 'REMOVE #bid, #bst', ConditionExpression: '#bid = :b',
          ExpressionAttributeNames: { '#bid': 'bookingId', '#bst': 'bookingStart' }, ExpressionAttributeValues: { ':b': bookingId } }));
        return true;
      } catch (e) { if (e?.name === 'ConditionalCheckFailedException') return false; throw e; }
    },
    /** Increment a per-hour counter and return the new count. */
    async hit(key, hourKey) {
      const r = await client.send(new C.UpdateCommand({ TableName: T, Key: { pk: `RL#${key}`, sk: hourKey },
        UpdateExpression: 'ADD hits :one SET #ttl = :ttl', ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':one': 1, ':ttl': Math.floor(Date.now() / 1000) + 7200 }, ReturnValues: 'UPDATED_NEW' }));
      return r.Attributes?.hits ?? 1;
    },
  };
}
