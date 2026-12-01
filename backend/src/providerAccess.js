import { query } from './db.js';

export const providerRoles = ['admin', 'provider', 'provider_manager'];

export async function accessibleProviderIds(user, client = { query }) {
  if (user.role === 'admin') return null;
  if (user.role === 'provider') {
    const result = await client.query('SELECT id FROM providers WHERE user_id=$1', [user.id]);
    return result.rows.map((row) => String(row.id));
  }
  if (user.role === 'provider_manager') {
    const result = await client.query(
      'SELECT provider_id AS id FROM provider_manager_assignments WHERE user_id=$1',
      [user.id],
    );
    return result.rows.map((row) => String(row.id));
  }
  return [];
}

export async function canAccessProvider(user, providerId, client = { query }) {
  if (user.role === 'admin') return true;
  const ids = await accessibleProviderIds(user, client);
  return ids.includes(String(providerId));
}

export async function requireProviderAccess(user, providerId, client = { query }) {
  if (!(await canAccessProvider(user, providerId, client))) {
    const error = new Error('Provider not found');
    error.statusCode = 404;
    throw error;
  }
}
