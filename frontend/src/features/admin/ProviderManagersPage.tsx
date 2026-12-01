import { useEffect, useState, type FormEvent } from 'react';
import { Card, Empty, Field, Heading, StatusPill } from '../../components/ui';
import { api, mutate } from '../../services/api';
import { useApp } from '../../app/AppContext';

type Manager = { id: string; full_name: string; email: string; mobile: string | null; is_active: boolean; must_change_password: boolean; providers: { id: string; name: string }[] };

export default function ProviderManagersPage() {
  const { data, run } = useApp();
  const [managers, setManagers] = useState<Manager[]>([]);
  const [editing, setEditing] = useState<Manager | null>(null);
  const [name, setName] = useState(''), [email, setEmail] = useState(''), [mobile, setMobile] = useState('');
  const [providerIds, setProviderIds] = useState<string[]>([]), [busy, setBusy] = useState(false);
  const load = async () => setManagers((await api<{ providerManagers: Manager[] }>('/admin/provider-managers')).providerManagers);
  useEffect(() => { void load(); }, []);
  const reset = () => { setEditing(null); setName(''); setEmail(''); setMobile(''); setProviderIds([]); };
  const select = (manager: Manager) => { setEditing(manager); setName(manager.full_name); setEmail(manager.email); setMobile(manager.mobile || ''); setProviderIds(manager.providers.map((p) => p.id)); };
  async function save(event: FormEvent) {
    event.preventDefault(); setBusy(true);
    await run(async () => {
      const result = await mutate<{ emailSent?: boolean; warning?: string }>(editing ? `/admin/provider-managers/${editing.id}` : '/admin/provider-managers', editing ? 'PUT' : 'POST', { fullName: name, email, mobile, providerIds });
      await load(); reset();
      if (result.warning) throw new Error(result.warning);
    }, editing ? 'Provider manager updated' : 'Provider manager created and credentials sent');
    setBusy(false);
  }
  return <section>
    <Heading title="Provider managers" subtitle="Create one login and assign the providers that account may manage." />
    <Card title={editing ? 'Edit provider manager' : 'Create provider manager'}>
      <form onSubmit={save}>
        <div className="form-grid">
          <Field label="Full name"><input required value={name} onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="Email"><input required type="email" disabled={Boolean(editing)} value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
          <Field label="Mobile"><input value={mobile} onChange={(e) => setMobile(e.target.value)} /></Field>
        </div>
        <fieldset className="space-top"><legend>Assigned providers</legend>
          <div className="checkbox-grid">{data.providers.map((provider) => <label key={provider.id}><input type="checkbox" checked={providerIds.includes(provider.id)} onChange={(e) => setProviderIds((current) => e.target.checked ? [...current, provider.id] : current.filter((id) => id !== provider.id))} /> {provider.full_name}</label>)}</div>
        </fieldset>
        <div className="actions space-top"><button className="btn" disabled={busy || !providerIds.length}>{editing ? 'Save changes' : 'Create and email credentials'}</button>{editing && <button type="button" className="btn secondary" onClick={reset}>Cancel</button>}</div>
      </form>
    </Card>
    <Card className="space-top">
      {!managers.length ? <Empty>No provider managers have been created.</Empty> : <div className="dashboard-table"><table><thead><tr><th>User</th><th>Assigned providers</th><th>Password</th><th>Status</th><th>Actions</th></tr></thead><tbody>{managers.map((manager) => <tr key={manager.id}><td><strong>{manager.full_name}</strong><div className="sub">{manager.email}</div></td><td>{manager.providers.map((p) => p.name).join(', ')}</td><td>{manager.must_change_password ? 'Temporary' : 'Changed'}</td><td><StatusPill status={manager.is_active ? 'Active' : 'Inactive'} /></td><td><div className="actions"><button className="btn secondary small" onClick={() => select(manager)}>Edit</button><button className="btn secondary small" disabled={!manager.is_active} onClick={() => { if (window.confirm(`Send a new temporary password to ${manager.email}? Their current sessions will be signed out.`)) void run(async () => { await mutate(`/admin/provider-managers/${manager.id}/resend-invite`, 'POST'); await load(); }, 'New temporary password sent'); }}>Resend invite</button><button className={`btn small ${manager.is_active ? 'danger' : ''}`} onClick={() => void run(async () => { await mutate(`/admin/provider-managers/${manager.id}/status`, 'PATCH', { active: !manager.is_active }); await load(); }, `Account ${manager.is_active ? 'deactivated' : 'activated'}`)}>{manager.is_active ? 'Deactivate' : 'Activate'}</button></div></td></tr>)}</tbody></table></div>}
    </Card>
  </section>;
}
