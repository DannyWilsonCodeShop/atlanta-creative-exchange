// Reset tokens. Items in ACE-Booking:
//   pk RESET#<sha256(email)>      sk TOKEN  tokenHash, expiresAt, used, attempts, username, ttl
//   pk RESETTOKEN#<tokenHash>     sk TOKEN  account (the RESET# pk above), ttl
// The raw token is never stored. `username` is the Cognito account identifier (the email in this pool);
// it is the one reversible value kept, because AdminSetUserPassword needs it. It is never logged.
// A new RESET# item overwrites the old one, so older links stop matching and read as "invalid".
import { randomBytes } from 'node:crypto';
import { sha256 } from './ratelimit.mjs';

export const TOKEN_LIFETIME_S = 3600;
export const MAX_ATTEMPTS = 5;
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const newToken = () => randomBytes(32).toString('base64url');

export const accountKey = (email) => `RESET#${sha256(email)}`;

export function createTokenStore(db, now = () => Date.now()) {
  const sec = () => Math.floor(now() / 1000);
  return {
    /** Create a token for the account and return the raw token (to be emailed, never stored). */
    async issue({ email, username }) {
      const token = newToken();
      const tokenHash = sha256(token);
      const account = accountKey(email);
      const expiresAt = sec() + TOKEN_LIFETIME_S;
      const ttl = expiresAt + 86400;
      await db.put({ pk: account, sk: 'TOKEN', tokenHash, expiresAt, used: false, attempts: 0, username, ttl });
      await db.put({ pk: `RESETTOKEN#${tokenHash}`, sk: 'TOKEN', account, ttl });
      return token;
    },
    /** -> { state: 'ok' | 'invalid' | 'used' | 'expired', item? } */
    async lookup(token) {
      if (typeof token !== 'string' || !TOKEN_RE.test(token)) return { state: 'invalid' };
      const tokenHash = sha256(token);
      const rev = await db.get(`RESETTOKEN#${tokenHash}`, 'TOKEN');
      if (!rev) return { state: 'invalid' };
      const item = await db.get(rev.account, 'TOKEN');
      if (!item || item.tokenHash !== tokenHash) return { state: 'invalid' }; // superseded
      if (item.used) return { state: 'used' };
      if (sec() >= item.expiresAt) return { state: 'expired' };
      return { state: 'ok', item };
    },
    /** Count one password attempt. False once MAX_ATTEMPTS is reached. */
    countAttempt(item) { return db.addAttempt(item.pk, MAX_ATTEMPTS); },
    /** Mark used. False if it was already used (a concurrent redeem won). */
    markUsed(item) { return db.markUsed(item.pk, item.tokenHash); },
  };
}

/** DynamoDB implementation of the db interface used by tokens.mjs and ratelimit.mjs. */
export function createDynamoDb({ client, C, table, counter }) {
  const isCondFail = (e) => e?.name === 'ConditionalCheckFailedException';
  return {
    incrementCounter: counter,
    async put(item) { await client.send(new C.PutCommand({ TableName: table, Item: item })); },
    async get(pk, sk) { return (await client.send(new C.GetCommand({ TableName: table, Key: { pk, sk }, ConsistentRead: true }))).Item || null; },
    async addAttempt(pk, max) {
      try {
        await client.send(new C.UpdateCommand({ TableName: table, Key: { pk, sk: 'TOKEN' },
          UpdateExpression: 'SET attempts = attempts + :one', ConditionExpression: 'attribute_exists(pk) AND attempts < :max',
          ExpressionAttributeValues: { ':one': 1, ':max': max } }));
        return true;
      } catch (e) { if (isCondFail(e)) return false; throw e; }
    },
    async markUsed(pk, tokenHash) {
      try {
        await client.send(new C.UpdateCommand({ TableName: table, Key: { pk, sk: 'TOKEN' },
          UpdateExpression: 'SET used = :t', ConditionExpression: 'used = :f AND tokenHash = :h',
          ExpressionAttributeValues: { ':t': true, ':f': false, ':h': tokenHash } }));
        return true;
      } catch (e) { if (isCondFail(e)) return false; throw e; }
    },
  };
}
