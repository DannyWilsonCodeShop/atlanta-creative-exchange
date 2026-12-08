import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeGroups, isTeamMember, canView } from './auth.mjs';

test('normalizeGroups handles arrays, strings and empties', () => {
  assert.deepEqual(normalizeGroups(['owner', ' manager ', '']), ['owner', 'manager']);
  assert.deepEqual(normalizeGroups('[owner manager]'), ['owner', 'manager']);
  assert.deepEqual(normalizeGroups('[owner, manager]'), ['owner', 'manager']);
  assert.deepEqual(normalizeGroups('owner,manager'), ['owner', 'manager']);
  assert.deepEqual(normalizeGroups(''), []);
  assert.deepEqual(normalizeGroups(null), []);
  assert.deepEqual(normalizeGroups(undefined), []);
});

test('isTeamMember is true only for owner or manager', () => {
  assert.equal(isTeamMember({ 'cognito:groups': '[owner]' }), true);
  assert.equal(isTeamMember({ 'cognito:groups': ['manager'] }), true);
  assert.equal(isTeamMember({ 'cognito:groups': ['customer'] }), false);
  assert.equal(isTeamMember({ 'cognito:groups': ['owners'] }), false);
  assert.equal(isTeamMember({}), false);
  assert.equal(isTeamMember(undefined), false);
});

test('canView allows team members and listed viewers only', () => {
  const entry = { viewers: ['sub-1'] };
  assert.equal(canView({ sub: 'sub-1', 'cognito:groups': ['customer'] }, entry), true);
  assert.equal(canView({ sub: 'sub-2', 'cognito:groups': ['customer'] }, entry), false);
  assert.equal(canView({ sub: 'sub-2', 'cognito:groups': ['owner'] }, entry), true);
  assert.equal(canView({ sub: '', 'cognito:groups': [] }, { viewers: [''] }), false);
  assert.equal(canView({ sub: 'sub-1' }, {}), false);
  assert.equal(canView(undefined, entry), false);
});
