// Hourly rate limits for /auth/forgot. Counters live in ACE-Booking:
//   pk RL#forgot#email#<sha256(email)>#<yyyymmddhh>   sk COUNT   n   ttl
//   pk RL#forgot#ip#<sha256(ip)>#<yyyymmddhh>         sk COUNT   n   ttl
// The increment is one conditional UpdateItem, so concurrent requests cannot exceed the limit.
import { createHash } from 'node:crypto';

export const LIMITS = { email: 3, ip: 10 };
export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');

/** yyyymmddhh in UTC. */
export function hourKey(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}`;
}

/** Count one forgot request against the email and IP limits. Returns true when allowed. */
export async function allowForgot(db, { email, ip, now }) {
  const hour = hourKey(now);
  const ttl = Math.floor(now / 1000) + 7200;
  const hit = (kind, id, limit) => db.incrementCounter(`RL#forgot#${kind}#${sha256(id)}#${hour}`, limit, ttl);
  if (!(await hit('email', email, LIMITS.email))) return false;
  return hit('ip', ip || 'unknown', LIMITS.ip);
}

/** DynamoDB implementation of db.incrementCounter(pk, limit, ttl) -> boolean. */
export function counterImpl({ client, C, table }) {
  return async (pk, limit, ttl) => {
    try {
      await client.send(new C.UpdateCommand({
        TableName: table, Key: { pk, sk: 'COUNT' },
        UpdateExpression: 'SET #n = if_not_exists(#n, :zero) + :one, #ttl = :ttl',
        ConditionExpression: 'attribute_not_exists(#n) OR #n < :limit',
        ExpressionAttributeNames: { '#n': 'n', '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':zero': 0, ':one': 1, ':limit': limit, ':ttl': ttl },
      }));
      return true;
    } catch (e) {
      if (e?.name === 'ConditionalCheckFailedException') return false;
      throw e;
    }
  };
}
