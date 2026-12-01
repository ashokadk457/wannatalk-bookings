import test from 'node:test';
import assert from 'node:assert/strict';
import { accessibleProviderIds, canAccessProvider, requireProviderAccess } from '../src/providerAccess.js';

function database(rows) {
  return { query: async () => ({ rows }) };
}

test('super admin can access every provider without an assignment query', async () => {
  let queried = false;
  const db = { query: async () => { queried = true; return { rows: [] }; } };
  assert.equal(await canAccessProvider({ role: 'admin', id: 'admin-1' }, 'provider-any', db), true);
  assert.equal(queried, false);
});

test('provider manager can access only explicitly assigned provider ids', async () => {
  const user = { role: 'provider_manager', id: 'manager-1' };
  const db = database([{ id: 'provider-a' }, { id: 'provider-b' }]);
  assert.deepEqual(await accessibleProviderIds(user, db), ['provider-a', 'provider-b']);
  assert.equal(await canAccessProvider(user, 'provider-a', db), true);
  assert.equal(await canAccessProvider(user, 'provider-x', db), false);
});

test('provider account remains limited to its own provider record', async () => {
  const user = { role: 'provider', id: 'provider-user' };
  const db = database([{ id: 'own-provider' }]);
  assert.equal(await canAccessProvider(user, 'own-provider', db), true);
  assert.equal(await canAccessProvider(user, 'other-provider', db), false);
});

test('provider access guard returns a non-enumerating 404 for unassigned providers', async () => {
  await assert.rejects(
    requireProviderAccess({ role: 'provider_manager', id: 'manager-1' }, 'provider-x', database([])),
    (error) => error.statusCode === 404 && error.message === 'Provider not found',
  );
});
