import { NavLink } from 'react-router-dom';
import { useApp } from '../../app/AppContext';

export default function BillingNav() {
  const { user } = useApp();
  if (user?.role === 'provider' || user?.role === 'provider_manager') {
    const base = user.role === 'provider_manager' ? '/provider_manager' : '/provider';
    return (
      <nav className="billing-nav" aria-label="Billing sections">
        <NavLink to={`${base}/billing/overview`}>Overview</NavLink>
        <NavLink to={`${base}/billing/profile`}>Billing &amp; bank details</NavLink>
        <NavLink to={`${base}/billing/invoices`}>Invoices</NavLink>
        <NavLink to={`${base}/billing/quotes`}>Quotes</NavLink>
        <NavLink to={`${base}/billing/outstanding`}>Outstanding</NavLink>
        <NavLink to={`${base}/billing/statements`}>Statements</NavLink>
      </nav>
    );
  }
  return (
    <nav className="billing-nav" aria-label="Billing sections">
      <NavLink to="/admin/billing/overview">Overview</NavLink>
      <NavLink to="/admin/billing/providers">Provider profiles</NavLink>
      <NavLink to="/admin/billing/default-bank">Default Bank</NavLink>
      <NavLink to="/admin/billing/companies">Financially Responsible Party</NavLink>
      <NavLink to="/admin/billing/invoices">Invoices</NavLink>
      <NavLink to="/admin/billing/quotes">Quotes</NavLink>
      <NavLink to="/admin/billing/outstanding">Outstanding</NavLink>
      <NavLink to="/admin/billing/statements">Statements</NavLink>
      <NavLink to="/admin/billing/payments">Payments</NavLink>
      <NavLink to="/admin/billing/audit">Audit history</NavLink>
    </nav>
  );
}
