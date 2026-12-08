// Access rules for the client demo service. No dependencies.

export function normalizeGroups(claim) {
  const list = Array.isArray(claim)
    ? claim
    : String(claim ?? '').replace(/[\[\]]/g, '').split(/[\s,]+/);
  return list.map((x) => String(x).trim()).filter(Boolean);
}

export function isTeamMember(claims) {
  const groups = normalizeGroups(claims?.['cognito:groups']);
  return groups.some((g) => g === 'owner' || g === 'manager');
}

export function canView(claims, indexEntry) {
  return (
    isTeamMember(claims) ||
    (typeof claims?.sub === 'string' &&
      claims.sub !== '' &&
      Array.isArray(indexEntry?.viewers) &&
      indexEntry.viewers.includes(claims.sub))
  );
}
