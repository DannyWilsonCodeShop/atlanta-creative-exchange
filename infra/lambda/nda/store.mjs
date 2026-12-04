// DynamoDB access for NDA records (table ACE-NDA, pk/sk strings).
//   NDA/<createdAtIso>#<ndaId>   one row per NDA event
// Row: ndaId, leadId, clientName, kind (sent|signed|client), status (pending|sent|signed|rejected),
//      sentAt, signedAt, fileKey, uploadedBy, createdAt. The lead's email is never stored.
// Volume is tiny, so everything is one Query on pk and filtered in memory.
export async function loadSdk() {
  const [{ DynamoDBClient }, lib] = await Promise.all([import('@aws-sdk/client-dynamodb'), import('@aws-sdk/lib-dynamodb')]);
  const { DynamoDBDocumentClient, ...C } = lib;
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' }));
  return { client, C };
}
const PK = 'NDA';
const byLatest = (a, b) => String(b.createdAt).localeCompare(String(a.createdAt));
/** "Not sent" / "Sent" / "Signed" for one lead. Any signed row wins, so a later send never downgrades Signed. */
export function leadStatus(rows) {
  const latest = (status, field) => rows.filter((r) => r.status === status && r[field]).map((r) => r[field]).sort().pop() || null;
  if (rows.some((r) => r.status === 'signed')) return { status: 'signed', sentAt: latest('sent', 'sentAt') || latest('signed', 'sentAt'), signedAt: latest('signed', 'signedAt') };
  if (rows.some((r) => r.status === 'sent')) return { status: 'sent', sentAt: latest('sent', 'sentAt'), signedAt: null };
  return { status: 'not_sent', sentAt: null, signedAt: null };
}
/** The row an uploaded signed copy attaches to: the lead's newest row still in status 'sent', or null. */
export function pickSentRow(rows, leadId) {
  return rows.filter((r) => r.leadId === leadId && r.status === 'sent').sort(byLatest)[0] || null;
}
export function createStore({ client, C, table }) {
  const T = table;
  const all = async () => {
    const items = []; let ExclusiveStartKey;
    do {
      const r = await client.send(new C.QueryCommand({ TableName: T, ExpressionAttributeNames: { '#pk': 'pk' },
        ExpressionAttributeValues: { ':pk': PK }, KeyConditionExpression: '#pk = :pk', ExclusiveStartKey }));
      items.push(...(r.Items || [])); ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  };
  return {
    async putRow(row) { await client.send(new C.PutCommand({ TableName: T, Item: { pk: PK, sk: `${row.createdAt}#${row.ndaId}`, ...row } })); },
    async getRow(ndaId) { return (await all()).find((r) => r.ndaId === ndaId) || null; },
    async updateRow(row, fields) {
      const names = {}, values = {}, sets = [];
      Object.entries(fields).forEach(([k, v], i) => { names[`#f${i}`] = k; values[`:v${i}`] = v; sets.push(`#f${i} = :v${i}`); });
      await client.send(new C.UpdateCommand({ TableName: T, Key: { pk: PK, sk: `${row.createdAt}#${row.ndaId}` },
        UpdateExpression: 'SET ' + sets.join(', '), ExpressionAttributeNames: names, ExpressionAttributeValues: values }));
    },
    async deleteRow(row) { await client.send(new C.DeleteCommand({ TableName: T, Key: { pk: PK, sk: `${row.createdAt}#${row.ndaId}` } })); },
    async listRows() { return (await all()).sort(byLatest); },
  };
}
