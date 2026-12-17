import bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'node:crypto';
import { Router } from 'express';
import { query, withTransaction } from '../db.js';
import { envNumber } from '../env.js';
import { publicUser, shouldExtendLogin, signPasswordChangeToken, signToken, verifyToken } from '../auth.js';
import { sendAdminChangedPasswordEmail, sendPasswordResetEmail } from '../mail.js';
import { authRequired } from '../middleware/authRequired.js';
import {
  createMfaChallenge,
  rememberTrustedDevice,
  sendMfaCode,
  trustedDeviceIsValid,
  verifyMfaCode,
} from '../mfa.js';

export const authRouter = Router();

const roleMap = new Set(['admin', 'provider_manager', 'provider', 'patient']);
const patientTitles = new Set(['Mr.', 'Mrs.', 'Ms.', 'Miss', 'Dr.', 'Prof.', 'Mx.']);
const otpMethods = new Set(['email', 'sms']);
const preferredContacts = new Set(['Email', 'SMS', 'Both']);
const registrationAttempts = new Map();
const passwordResetAttempts = new Map();
const loginAttempts = new Map();
const passwordResetMessage = 'If an active account exists for that email address, a password reset link has been sent.';
const resetTokenTtlMinutes = envNumber('RESET_TOKEN_TTL_MINUTES', 30, { min: 10, max: 120 });

function registrationRateLimit(req, res, next) {
  const now = Date.now();
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  const recent = (registrationAttempts.get(key) || []).filter((time) => now - time < 15 * 60 * 1000);
  if (recent.length >= 5) return res.status(429).json({ error: 'Too many registration attempts. Try again later.' });
  recent.push(now);
  registrationAttempts.set(key, recent);
  next();
}

function cleanText(value, maxLength = 120) {
  const text = String(value || '').trim().slice(0, maxLength);
  return /[<>]/.test(text) ? '' : text;
}

function passwordResetRateLimit(req, res, next) {
  const now = Date.now();
  const email = String(req.body.email || '').trim().toLowerCase();
  const key = `${req.ip || req.socket.remoteAddress || 'unknown'}:${email}`;
  const recent = (passwordResetAttempts.get(key) || []).filter((time) => now - time < 15 * 60 * 1000);
  if (recent.length >= 5) return res.status(429).json({ error: 'Too many password reset attempts. Try again later.' });
  recent.push(now);
  passwordResetAttempts.set(key, recent);
  next();
}

function resetTokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

function loginRateLimit(req, res, next) {
  const now = Date.now();
  const email = String(req.body.email || '').trim().toLowerCase();
  const key = `${req.ip || req.socket.remoteAddress || 'unknown'}:${email}`;
  const recent = (loginAttempts.get(key) || []).filter((time) => now - time < 15 * 60 * 1000);
  if (recent.length >= 10) return res.status(429).json({ error: 'Too many login attempts. Try again later.' });
  recent.push(now);
  loginAttempts.set(key, recent);
  next();
}

async function requestIsAdmin(req) {
  const header = req.get('authorization') || '';
  if (!header.startsWith('Bearer ')) return false;
  try {
    const claims = verifyToken(header.slice(7));
    const result = await query(
      `SELECT id FROM app_users
       WHERE id = $1 AND role = 'admin' AND is_active = true AND auth_version = $2`,
      [claims.id, Number(claims.authVersion || 0)]
    );
    return Boolean(result.rows[0]);
  } catch {
    return false;
  }
}

authRouter.post('/register', registrationRateLimit, async (req, res, next) => {
  const role = String(req.body.role || '').trim();
  const submittedFullName = cleanText(req.body.fullName, 100);
  const email = String(req.body.email || '').trim().toLowerCase().slice(0, 254);
  const mobile = cleanText(req.body.mobile, 30) || null;
  const password = String(req.body.password || '');
  const preferredContact = cleanText(req.body.preferredContact, 30) || 'Email';
  const title = cleanText(req.body.title, 20);
  const firstName = cleanText(req.body.firstName, 50);
  const lastName = cleanText(req.body.lastName, 50);
  const identityDocument = cleanText(req.body.identityDocument, 30);
  const dateOfBirth = String(req.body.dateOfBirth || '').trim();
  const nationality = cleanText(req.body.nationality, 80);
  const otpMethod = String(req.body.otpMethod || 'email').trim().toLowerCase();
  const fullName = role === 'patient' && firstName && lastName
    ? `${firstName} ${lastName}`.slice(0, 100)
    : submittedFullName;

  if (!roleMap.has(role) || !fullName || !/^\S+@\S+\.\S+$/.test(email)) {
    return res.status(400).json({ error: 'Valid name, email and account type are required' });
  }
  if (role === 'admin' || role === 'provider_manager') return res.status(403).json({ error: 'This account type cannot be registered publicly' });
  if (password.length < 8 || password.length > 128) {
    return res.status(400).json({ error: 'Password must be between 8 and 128 characters' });
  }

  const isPatient = role === 'patient';
  const professionalTitle = cleanText(req.body.professionalTitle, 100) || 'Provider';
  const duration = [30, 60, 90, 120].includes(Number(req.body.durationMinutes)) ? Number(req.body.durationMinutes) : 60;
  const bio = cleanText(req.body.bio, 500) || null;
  const providerTitle = cleanText(req.body.title, 20) || null;
  const specialty = cleanText(req.body.specialty, 100) || null;
  const subSpecialties = Array.isArray(req.body.subSpecialties) ? req.body.subSpecialties.map((value) => cleanText(value, 150)).filter(Boolean).slice(0, 20) : [];
  const medicalRegistrationNumber = cleanText(req.body.medicalRegistrationNumber, 80) || null;
  const practiceNumber = cleanText(req.body.practiceNumber, 80) || null;
  const practiceSetting = cleanText(req.body.practiceSetting, 80) || null;
  const privatePracticeName = cleanText(req.body.privatePracticeName, 150) || null;
  const requestedLocations = Array.isArray(req.body.locations)
    ? [...new Set(req.body.locations.map((value) => cleanText(value, 50)).filter(Boolean))]
    : [];
  if (role === 'provider' && !requestedLocations.length) {
    return res.status(400).json({ error: 'Choose at least one practice location' });
  }

  try {
    const createdByAdmin = await requestIsAdmin(req);
    if (!preferredContacts.has(preferredContact)) {
      return res.status(400).json({ error: 'Invalid preferred contact method' });
    }
    if (isPatient) {
      const parsedBirthDate = /^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)
        ? new Date(`${dateOfBirth}T00:00:00Z`)
        : null;
      const earliestBirthDate = new Date('1900-01-01T00:00:00Z');
      const tomorrow = new Date();
      tomorrow.setUTCHours(0, 0, 0, 0);
      tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
      if (!patientTitles.has(title) || !firstName || !lastName) {
        return res.status(400).json({ error: 'Title, first name and last name are required' });
      }
      if (!identityDocument || identityDocument.length < 5) {
        return res.status(400).json({ error: 'A valid South African ID or passport number is required' });
      }
      if (
        !parsedBirthDate ||
        Number.isNaN(parsedBirthDate.getTime()) ||
        parsedBirthDate.toISOString().slice(0, 10) !== dateOfBirth ||
        parsedBirthDate < earliestBirthDate ||
        parsedBirthDate >= tomorrow
      ) {
        return res.status(400).json({ error: 'A valid date of birth is required' });
      }
      if (!nationality) return res.status(400).json({ error: 'Nationality is required' });
      if (!mobile || !/^\+?[0-9][0-9 ()-]{7,28}$/.test(mobile)) {
        return res.status(400).json({ error: 'A valid phone or mobile number is required' });
      }
      if (!otpMethods.has(otpMethod)) {
        return res.status(400).json({ error: 'Choose email or phone for OTP authentication' });
      }
      if (!createdByAdmin && otpMethod === 'sms' && (!mobile || !/^\+?[0-9][0-9 ()-]{7,28}$/.test(mobile))) {
        return res.status(400).json({ error: 'A valid phone or mobile number is required for phone OTP' });
      }
      if (!createdByAdmin && (!req.body.patientConsentAccepted || !req.body.termsAccepted || !req.body.privacyAccepted)) {
        return res.status(400).json({ error: 'Patient Consent, Terms and Conditions, and Privacy Policy must be accepted' });
      }
      if (!process.env.PII_ENCRYPTION_KEY && !process.env.JWT_SECRET) {
        const configurationError = new Error('PII_ENCRYPTION_KEY or JWT_SECRET is required to protect patient identity documents');
        configurationError.statusCode = 503;
        throw configurationError;
      }
    }
    const registered = await withTransaction(async (client) => {
      const passwordHash = await bcrypt.hash(password, 12);
      const userResult = await client.query(
        `INSERT INTO app_users (full_name, email, mobile, password_hash, role, preferred_contact, preferred_otp_method, is_active, registration_status, registration_verification_required)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id, full_name, email, mobile, role, preferred_contact, is_active, registration_status, auth_version`,
        [fullName, email, mobile, passwordHash, role, preferredContact, !createdByAdmin ? otpMethod : null, createdByAdmin && isPatient, isPatient ? 'approved' : 'pending', !createdByAdmin]
      );
      const user = userResult.rows[0];
      let entityId = null;

      if (role === 'patient') {
        const encryptionKey = process.env.PII_ENCRYPTION_KEY || process.env.JWT_SECRET;
        const patient = await client.query(
          `INSERT INTO patients (
             user_id, title, first_name, last_name, identity_document_encrypted,
             date_of_birth, nationality, patient_consent_accepted_at,
             terms_accepted_at, privacy_accepted_at
           )
           VALUES (
             $1, $2, $3, $4, pgp_sym_encrypt($5, $6, 'cipher-algo=aes256'),
             $7::date, $8,
             CASE WHEN $9 THEN now() ELSE NULL END,
             CASE WHEN $10 THEN now() ELSE NULL END,
             CASE WHEN $11 THEN now() ELSE NULL END
           )
           RETURNING id`,
          [
            user.id,
            title,
            firstName,
            lastName,
            identityDocument,
            encryptionKey,
            dateOfBirth,
            nationality,
            Boolean(req.body.patientConsentAccepted),
            Boolean(req.body.termsAccepted),
            Boolean(req.body.privacyAccepted),
          ]
        );
        entityId = patient.rows[0].id;
      } else if (role === 'provider') {
        const provider = await client.query(
          `INSERT INTO providers (user_id, title, professional_title, specialty, sub_specialties, medical_registration_number, practice_number, practice_setting, private_practice_name, default_duration_minutes, bio, is_online)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, false) RETURNING id`,
          [user.id, providerTitle, professionalTitle, specialty, subSpecialties, medicalRegistrationNumber, practiceNumber, practiceSetting, privatePracticeName, duration, bio]
        );
        entityId = provider.rows[0].id;
        const locations = await client.query(`SELECT id, name FROM locations WHERE name = ANY($1::text[]) AND is_active = true`, [requestedLocations]);
        if (locations.rows.length !== requestedLocations.length) {
          const error = new Error('One or more practice locations are invalid');
          error.statusCode = 400;
          throw error;
        }
        for (const location of locations.rows) {
          await client.query(`INSERT INTO provider_locations (provider_id, location_id) VALUES ($1, $2)`, [entityId, location.id]);
        }
        for (let day = 1; day <= 5; day += 1) {
          await client.query(
            `INSERT INTO provider_availability (provider_id, day_of_week, is_available, start_time, end_time)
             VALUES ($1, $2, true, '09:00', '17:00')`,
            [entityId, day]
          );
        }
      }

      await client.query(
        `INSERT INTO audit_logs (user_id, user_name, user_role, action, details)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [user.id, user.full_name, user.role, isPatient ? 'Patient registered' : 'Registration requested', JSON.stringify({ registrationStatus: user.registration_status })]
      );
      return { ...user, entity_id: entityId };
    });

    if (createdByAdmin) {
      return res.status(isPatient ? 201 : 202).json({
        status: isPatient ? 'approved' : 'pending',
        message: isPatient ? 'Patient account created. Multi-factor authentication will be required at login.' : 'Registration submitted for administrator approval',
      });
    }

    const challenge = await createMfaChallenge({
      user: registered,
      purpose: 'registration',
      requestedIp: req.ip || req.socket.remoteAddress || null,
    });
    return res.status(202).json({
      status: 'verification_required',
      verificationRequired: true,
      purpose: 'registration',
      role,
      ...challenge,
      preferredMethod: !createdByAdmin ? otpMethod : undefined,
      message: 'Verify your email address or mobile number to complete registration.',
    });

  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'An account already exists for this email address' });
    return next(error);
  }
});

authRouter.post('/forgot-password', passwordResetRateLimit, async (req, res, next) => {
  const email = String(req.body.email || '').trim().toLowerCase().slice(0, 254);

  try {
    const result = await query(
      `SELECT id, full_name, email, role
       FROM app_users
       WHERE lower(email) = $1 AND is_active = true`,
      [email]
    );
    const user = result.rows[0];

    if (user) {
      const token = randomBytes(32).toString('base64url');
      const tokenHash = resetTokenHash(token);
      await withTransaction(async (client) => {
        await client.query(
          `UPDATE password_reset_tokens SET used_at = now()
           WHERE user_id = $1 AND used_at IS NULL`,
          [user.id]
        );
        await client.query(
          `INSERT INTO password_reset_tokens (user_id, token_hash, requested_ip, expires_at)
           VALUES ($1, $2, $3, now() + ($4::float8 * interval '1 minute'))`,
          [user.id, tokenHash, req.ip || req.socket.remoteAddress || null, resetTokenTtlMinutes]
        );
        await client.query(
          `INSERT INTO audit_logs (user_id, user_name, user_role, action, details)
           VALUES ($1, $2, $3, 'Requested password reset', $4::jsonb)`,
          [user.id, user.full_name, user.role, JSON.stringify({ requestedIp: req.ip || req.socket.remoteAddress || null })]
        );
      });

      sendPasswordResetEmail({ email: user.email, fullName: user.full_name, token, expiresMinutes: resetTokenTtlMinutes })
        .catch((error) => console.error('Password reset email failed:', error.message));
    }

    res.json({ message: passwordResetMessage });
  } catch (error) {
    next(error);
  }
});

authRouter.post('/reset-password', passwordResetRateLimit, async (req, res, next) => {
  const token = String(req.body.token || '');
  const password = String(req.body.password || '');
  const confirmPassword = String(req.body.confirmPassword || '');

  if (!token || token.length > 200) return res.status(400).json({ error: 'Invalid or expired password reset link' });
  if (password !== confirmPassword) return res.status(400).json({ error: 'Passwords do not match' });
  if (password.length < 8 || password.length > 128) {
    return res.status(400).json({ error: 'Password must be between 8 and 128 characters' });
  }

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const tokenHash = resetTokenHash(token);
    const resetUser = await withTransaction(async (client) => {
      const result = await client.query(
        `SELECT t.id AS token_id, u.id, u.full_name, u.email, u.role
         FROM password_reset_tokens t
         JOIN app_users u ON u.id = t.user_id
         WHERE t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > now() AND u.is_active = true
         FOR UPDATE OF t, u`,
        [tokenHash]
      );
      const user = result.rows[0];
      if (!user) return null;

      await client.query(
        `UPDATE app_users
         SET password_hash = $1, must_change_password=false, temporary_password_expires_at=null,
             auth_version = auth_version + 1, updated_at = now()
         WHERE id = $2`,
        [passwordHash, user.id]
      );
      await client.query(
        `UPDATE password_reset_tokens SET used_at = now()
         WHERE user_id = $1 AND used_at IS NULL`,
        [user.id]
      );
      await client.query(
        `UPDATE trusted_devices SET revoked_at = now()
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [user.id]
      );
      await client.query(
        `UPDATE auth_otp_challenges SET consumed_at = now()
         WHERE user_id = $1 AND consumed_at IS NULL`,
        [user.id]
      );
      await client.query(
        `INSERT INTO audit_logs (user_id, user_name, user_role, action, details)
         VALUES ($1, $2, $3, 'Reset password', '{}'::jsonb)`,
        [user.id, user.full_name, user.role]
      );
      return user;
    });

    if (!resetUser) return res.status(400).json({ error: 'Invalid or expired password reset link' });
    res.json({ message: 'Password updated successfully', email: resetUser.email, role: resetUser.role });
  } catch (error) {
    next(error);
  }
});

authRouter.post('/admin/change-password', authRequired(['admin']), async (req, res, next) => {
  const accountId = String(req.body.accountId || '').trim();
  const accountType = String(req.body.accountType || '').trim();
  const password = String(req.body.password || '');
  const confirmPassword = String(req.body.confirmPassword || '');

  if (!accountId || !['provider', 'patient'].includes(accountType)) {
    return res.status(400).json({ error: 'Choose a provider or patient account' });
  }
  if (password !== confirmPassword) return res.status(400).json({ error: 'Passwords do not match' });
  if (password.length < 8 || password.length > 128) {
    return res.status(400).json({ error: 'Password must be between 8 and 128 characters' });
  }

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const changed = await withTransaction(async (client) => {
      const entityTable = accountType === 'provider' ? 'providers' : 'patients';
      const result = await client.query(
        `SELECT u.id, u.full_name, u.email, u.role
         FROM ${entityTable} entity
         JOIN app_users u ON u.id = entity.user_id
         WHERE entity.id = $1 AND u.role = $2
         FOR UPDATE OF u`,
        [accountId, accountType]
      );
      const account = result.rows[0];
      if (!account) return null;

      await client.query(
        `UPDATE app_users
         SET password_hash = $1, must_change_password = false,
             temporary_password_expires_at = null, auth_version = auth_version + 1,
             updated_at = now()
         WHERE id = $2`,
        [passwordHash, account.id]
      );
      await client.query(
        `UPDATE trusted_devices SET revoked_at = now()
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [account.id]
      );
      await client.query(
        `UPDATE auth_otp_challenges SET consumed_at = now()
         WHERE user_id = $1 AND consumed_at IS NULL`,
        [account.id]
      );
      await client.query(
        `UPDATE password_reset_tokens SET used_at = now()
         WHERE user_id = $1 AND used_at IS NULL`,
        [account.id]
      );
      await client.query(
        `INSERT INTO audit_logs (user_id, user_name, user_role, action, details)
         VALUES ($1, $2, $3, 'Changed account password', $4::jsonb)`,
        [req.user.id, req.user.name || req.user.email || 'Administrator', req.user.role,
          JSON.stringify({ targetUserId: account.id, targetRole: account.role, targetEmail: account.email })]
      );
      return account;
    });

    if (!changed) return res.status(404).json({ error: 'Account not found' });
    try {
      await sendAdminChangedPasswordEmail({
        email: changed.email,
        fullName: changed.full_name,
        password,
        role: changed.role,
      });
    } catch (mailError) {
      console.error('Changed-password email failed:', mailError.message);
      return res.status(502).json({ error: 'Password changed, but the email could not be sent' });
    }
    res.json({ message: `Password updated and emailed to ${changed.full_name}` });
  } catch (error) {
    next(error);
  }
});

// POST /api/auth/login { email, password, role }
authRouter.post('/login', loginRateLimit, async (req, res, next) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const role = String(req.body.role || '').trim();

  if (!email || !password || !roleMap.has(role)) {
    return res.status(400).json({ error: 'Email, password and valid role are required' });
  }

  try {
    const result = await query(
      `SELECT u.id, u.full_name, u.email, u.mobile, u.password_hash, u.role, u.auth_version,
              u.preferred_contact, u.is_active, u.registration_status, u.registration_verification_required,
              u.must_change_password,u.temporary_password_expires_at,
              COALESCE(p.id, pat.id) AS entity_id
       FROM app_users u
       LEFT JOIN providers p ON p.user_id = u.id
       LEFT JOIN patients pat ON pat.user_id = u.id
       WHERE lower(u.email) = $1 AND u.role = $2`,
      [email, role]
    );

    const user = result.rows[0];
    if (!user) return res.status(401).json({ error: 'Incorrect email, password, or account type' });
    if (!user.password_hash) return res.status(401).json({ error: 'Password not set for this account' });

    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(401).json({ error: 'Incorrect login details' });
    if (user.must_change_password) {
      if (!user.temporary_password_expires_at || new Date(user.temporary_password_expires_at) <= new Date()) {
        return res.status(403).json({ error: 'Your temporary password has expired. Ask a Super Admin to create a new invitation.' });
      }
      return res.json({ mustChangePassword: true, passwordChangeToken: signPasswordChangeToken(user) });
    }
    if (user.registration_verification_required) {
      const challenge = await createMfaChallenge({
        user,
        purpose: 'registration',
        requestedIp: req.ip || req.socket.remoteAddress || null,
      });
      return res.json({ mfaRequired: true, purpose: 'registration', role: user.role, ...challenge });
    }
    if (!user.is_active) {
      const message = user.registration_status === 'pending' ? 'Your registration is awaiting administrator approval' : 'This account is not active';
      return res.status(403).json({ error: message });
    }
    if (await trustedDeviceIsValid(req, user.id)) {
      const useExtendedLogin = shouldExtendLogin(user.role, true);
      return res.json({ token: signToken(user, useExtendedLogin), user: publicUser(user), trustedDevice: true });
    }

    const challenge = await createMfaChallenge({
      user,
      purpose: 'login',
      requestedIp: req.ip || req.socket.remoteAddress || null,
    });
    res.json({ mfaRequired: true, purpose: 'login', ...challenge });
  } catch (error) {
    next(error);
  }
});

authRouter.post('/change-temporary-password', loginRateLimit, async (req, res, next) => {
  const changeToken = String(req.body.passwordChangeToken || '');
  const password = String(req.body.password || '');
  const confirmPassword = String(req.body.confirmPassword || '');
  if (password !== confirmPassword) return res.status(400).json({ error: 'Passwords do not match' });
  if (password.length < 8 || password.length > 128) return res.status(400).json({ error: 'Password must be between 8 and 128 characters' });
  let claims;
  try {
    claims = verifyToken(changeToken);
  } catch {
    return res.status(400).json({ error: 'This password-change request is invalid or expired' });
  }
  if (claims.purpose !== 'temporary-password-change') return res.status(400).json({ error: 'Invalid password-change request' });
  try {
    const user = await withTransaction(async (client) => {
      const current = await client.query(
        `SELECT id,full_name,email,mobile,role,auth_version,preferred_contact,is_active,must_change_password,password_hash
         FROM app_users WHERE id=$1 AND is_active=true FOR UPDATE`, [claims.id],
      );
      const account = current.rows[0];
      if (!account || !account.must_change_password || Number(account.auth_version) !== Number(claims.authVersion || 0)) {
        throw Object.assign(new Error('This password-change request is no longer valid'), { statusCode: 400 });
      }
      if (await bcrypt.compare(password, account.password_hash)) {
        throw Object.assign(new Error('Choose a password different from the temporary password'), { statusCode: 400 });
      }
      const passwordHash = await bcrypt.hash(password, 12);
      const updated = await client.query(
        `UPDATE app_users SET password_hash=$1,must_change_password=false,temporary_password_expires_at=null,
          auth_version=auth_version+1,updated_at=now() WHERE id=$2
         RETURNING id,full_name,email,mobile,role,auth_version,preferred_contact,is_active,must_change_password`,
        [passwordHash, account.id],
      );
      await client.query(`INSERT INTO audit_logs(user_id,user_name,user_role,action,details) VALUES($1,$2,$3,'Changed temporary password','{}'::jsonb)`, [account.id, account.full_name, account.role]);
      return updated.rows[0];
    });
    res.json({ token: signToken(user), user: publicUser(user), status: 'approved' });
  } catch (error) { next(error); }
});

authRouter.post('/mfa/send', async (req, res, next) => {
  try {
    const challengeId = String(req.body.challengeId || '');
    const method = String(req.body.method || '');
    if (!challengeId || !['email', 'sms'].includes(method)) return res.status(400).json({ error: 'Challenge and delivery method are required' });
    const delivery = await sendMfaCode({ challengeId, method });
    res.json({ message: `Verification code sent by ${method === 'sms' ? 'SMS' : 'email'}`, ...delivery });
  } catch (error) {
    next(error);
  }
});

authRouter.post('/mfa/verify', async (req, res, next) => {
  try {
    const challengeId = String(req.body.challengeId || '');
    const code = String(req.body.code || '').replace(/\D/g, '').slice(0, 8);
    const trustDevice = Boolean(req.body.trustDevice);
    if (!challengeId || code.length < 6) return res.status(400).json({ error: 'Enter the verification code' });
    const verification = await verifyMfaCode({ challengeId, code });
    const { challenge, user } = verification;

    if (challenge.purpose === 'registration' && user.role === 'provider' && user.registration_status !== 'approved') {
      return res.json({ status: 'pending', role: user.role, email: user.email, message: 'Contact verified. Your provider registration is awaiting administrator approval.' });
    }
    if (!user.is_active) return res.status(403).json({ error: 'This account is not active' });
    if (trustDevice) await rememberTrustedDevice({ req, res, userId: user.id });
    const useExtendedLogin = shouldExtendLogin(user.role, trustDevice);
    res.json({ status: 'approved', token: signToken(user, useExtendedLogin), user: publicUser(user), trustedDevice: trustDevice });
  } catch (error) {
    next(error);
  }
});

authRouter.get('/me', authRequired(), async (req, res) => {
  const result = await query(
    `SELECT u.id, u.full_name, u.email, u.mobile, u.role, u.preferred_contact,u.must_change_password,
            u.is_active, COALESCE(p.id, pat.id) AS entity_id
     FROM app_users u
     LEFT JOIN providers p ON p.user_id = u.id
     LEFT JOIN patients pat ON pat.user_id = u.id
     WHERE u.id = $1`,
    [req.user.id]
  );
  res.json({ user: publicUser(result.rows[0]) });
});
