import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { query, withTransaction } from '../db.js';
import { authRequired } from '../middleware/authRequired.js';
import { sendProviderManagerCredentialsEmail } from '../mail.js';

export const providerManagersRouter = Router();
providerManagersRouter.use(authRequired(['admin']));

const emailPattern = /^\S+@\S+\.\S+$/;
const temporaryPassword = () => `${crypto.randomBytes(12).toString('base64url')}!7a`;

async function validateProviderIds(client, providerIds) {
  const ids = [...new Set((Array.isArray(providerIds) ? providerIds : []).map(String))];
  if (!ids.length) throw Object.assign(new Error('Assign at least one provider'), { statusCode: 400 });
  const found = await client.query('SELECT id FROM providers WHERE id=ANY($1::uuid[])', [ids]);
  if (found.rows.length !== ids.length) throw Object.assign(new Error('One or more providers are invalid'), { statusCode: 400 });
  return ids;
}

async function replaceAssignments(client, userId, providerIds, assignedBy) {
  const ids = await validateProviderIds(client, providerIds);
  await client.query('DELETE FROM provider_manager_assignments WHERE user_id=$1', [userId]);
  await client.query(
    `INSERT INTO provider_manager_assignments(user_id,provider_id,assigned_by)
     SELECT $1, unnest($2::uuid[]), $3`,
    [userId, ids, assignedBy],
  );
  return ids;
}

providerManagersRouter.get('/', async (_req, res) => {
  const result = await query(
    `SELECT u.id,u.full_name,u.email,u.mobile,u.is_active,u.must_change_password,u.created_at,
            COALESCE(json_agg(json_build_object('id',p.id,'name',pu.full_name) ORDER BY pu.full_name)
              FILTER(WHERE p.id IS NOT NULL),'[]') providers
     FROM app_users u
     LEFT JOIN provider_manager_assignments a ON a.user_id=u.id
     LEFT JOIN providers p ON p.id=a.provider_id
     LEFT JOIN app_users pu ON pu.id=p.user_id
     WHERE u.role='provider_manager'
     GROUP BY u.id ORDER BY u.full_name`,
  );
  res.json({ providerManagers: result.rows });
});

providerManagersRouter.post('/', async (req, res, next) => {
  const fullName = String(req.body.fullName || '').trim().slice(0, 100);
  const email = String(req.body.email || '').trim().toLowerCase();
  const mobile = String(req.body.mobile || '').trim().slice(0, 30) || null;
  if (!fullName || !emailPattern.test(email)) return res.status(400).json({ error: 'Name and a valid email are required' });
  const password = temporaryPassword();
  try {
    const manager = await withTransaction(async (client) => {
      const duplicate = await client.query('SELECT 1 FROM app_users WHERE lower(email)=lower($1)', [email]);
      if (duplicate.rows[0]) throw Object.assign(new Error('An account already uses this email'), { statusCode: 409 });
      const passwordHash = await bcrypt.hash(password, 12);
      const created = await client.query(
        `INSERT INTO app_users(full_name,email,mobile,password_hash,role,is_active,registration_status,
          registration_verification_required,must_change_password,temporary_password_expires_at)
         VALUES($1,$2,$3,$4,'provider_manager',true,'approved',false,true,now()+interval '72 hours')
         RETURNING id,full_name,email,mobile,is_active,must_change_password`,
        [fullName, email, mobile, passwordHash],
      );
      const providerIds = await replaceAssignments(client, created.rows[0].id, req.body.providerIds, req.user.id);
      await client.query(
        `INSERT INTO audit_logs(user_id,user_name,user_role,action,details)
         VALUES($1,$2,$3,'Created provider manager',$4::jsonb)`,
        [req.user.id, req.user.name, req.user.role, JSON.stringify({ managerUserId: created.rows[0].id, providerIds })],
      );
      return created.rows[0];
    });
    try {
      await sendProviderManagerCredentialsEmail({ email, fullName, temporaryPassword: password });
    } catch (mailError) {
      console.error('Provider manager credentials email failed', mailError);
      return res.status(201).json({ providerManager: manager, emailSent: false, warning: 'Account created, but the credentials email could not be sent' });
    }
    res.status(201).json({ providerManager: manager, emailSent: true });
  } catch (error) { next(error); }
});

providerManagersRouter.put('/:id', async (req, res, next) => {
  const fullName = String(req.body.fullName || '').trim().slice(0, 100);
  const mobile = String(req.body.mobile || '').trim().slice(0, 30) || null;
  if (!fullName) return res.status(400).json({ error: 'Name is required' });
  try {
    const manager = await withTransaction(async (client) => {
      const updated = await client.query(
        `UPDATE app_users SET full_name=$1,mobile=$2,updated_at=now()
         WHERE id=$3 AND role='provider_manager' RETURNING id,full_name,email,mobile,is_active`,
        [fullName, mobile, req.params.id],
      );
      if (!updated.rows[0]) throw Object.assign(new Error('Provider manager not found'), { statusCode: 404 });
      const providerIds = await replaceAssignments(client, req.params.id, req.body.providerIds, req.user.id);
      await client.query(`INSERT INTO audit_logs(user_id,user_name,user_role,action,details) VALUES($1,$2,$3,'Updated provider manager',$4::jsonb)`, [req.user.id, req.user.name, req.user.role, JSON.stringify({ managerUserId: req.params.id, providerIds })]);
      return updated.rows[0];
    });
    res.json({ providerManager: manager });
  } catch (error) { next(error); }
});

providerManagersRouter.post('/:id/resend-invite', async (req, res, next) => {
  const password = temporaryPassword();
  try {
    await withTransaction(async (client) => {
      const passwordHash = await bcrypt.hash(password, 12);
      const updated = await client.query(
        `UPDATE app_users SET password_hash=$1,must_change_password=true,
          temporary_password_expires_at=now()+interval '72 hours',auth_version=auth_version+1,updated_at=now()
         WHERE id=$2 AND role='provider_manager' AND is_active=true
         RETURNING id,full_name,email`,
        [passwordHash, req.params.id],
      );
      if (!updated.rows[0]) throw Object.assign(new Error('Active provider manager not found'), { statusCode: 404 });
      await sendProviderManagerCredentialsEmail({ email: updated.rows[0].email, fullName: updated.rows[0].full_name, temporaryPassword: password });
      await client.query(`INSERT INTO audit_logs(user_id,user_name,user_role,action,details) VALUES($1,$2,$3,'Resent provider manager invitation',$4::jsonb)`, [req.user.id, req.user.name, req.user.role, JSON.stringify({ managerUserId: req.params.id })]);
      return updated.rows[0];
    });
    res.json({ message: 'New temporary password sent successfully' });
  } catch (error) { next(error); }
});

providerManagersRouter.patch('/:id/status', async (req, res) => {
  const active = Boolean(req.body.active);
  const result = await query(
    `UPDATE app_users SET is_active=$1,auth_version=auth_version+1,updated_at=now()
     WHERE id=$2 AND role='provider_manager' RETURNING id,is_active`,
    [active, req.params.id],
  );
  if (!result.rows[0]) return res.status(404).json({ error: 'Provider manager not found' });
  res.json({ providerManager: result.rows[0] });
});
