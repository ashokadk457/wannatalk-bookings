import { useState, type FormEvent } from 'react';
import { useApp } from '../../app/AppContext';
import { Field } from '../../components/ui';
import Modal from '../../components/Modal';
import { mutate } from '../../services/api';
import type { Patient, Provider } from '../../types';

export default function AccountPasswordModal({
  account,
  onClose,
}: {
  account: Patient | Provider;
  onClose: () => void;
}) {
  const { run } = useApp();
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const accountType = 'professional_title' in account ? 'provider' : 'patient';

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (password !== confirmPassword) return;
    setBusy(true);
    const ok = await run(
      () => mutate('/auth/admin/change-password', 'POST', {
        accountType,
        accountId: account.id,
        password,
        confirmPassword,
      }),
      'Password reset and emailed successfully',
    );
    setBusy(false);
    if (ok) onClose();
  }

  return (
    <Modal title={`Reset password — ${account.full_name}`} onClose={onClose}>
      <form onSubmit={submit}>
        <fieldset disabled={busy} className="form-reset">
          <div className="form-grid">
            <Field label="New password">
              <input required type="password" minLength={8} maxLength={128} autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} />
            </Field>
            <Field label="Confirm password">
              <input required type="password" minLength={8} maxLength={128} autoComplete="new-password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} />
            </Field>
          </div>
          {confirmPassword && password !== confirmPassword && <p role="alert" className="error">Passwords do not match.</p>}
          <p className="sub space-top">The new password will be emailed to {account.email}. Current sessions will be signed out.</p>
          <button className="btn space-top" disabled={password.length < 8 || password !== confirmPassword}>
            {busy ? 'Resetting…' : 'Reset password'}
          </button>
        </fieldset>
      </form>
    </Modal>
  );
}
