'use strict';

// Each capability is a task a team member may do. Owners always have all of them.
// Managers start with the daily work set and owners can tick more on the Team page.
const PERMISSIONS = [
  {
    key: 'properties.manage',
    label: 'Properties & rooms',
    description: 'Add and edit properties and rooms.',
  },
  {
    key: 'tenants.manage',
    label: 'Tenants & leases',
    description: 'Add and edit tenants, start leases and end leases.',
  },
  {
    key: 'billing.manage',
    label: 'Payments',
    description: 'Record rent payments and print receipts.',
  },
  {
    key: 'operations.manage',
    label: 'Maintenance',
    description: 'Add and update maintenance records and costs.',
  },
  {
    key: 'reports.view',
    label: 'Ledger & reports',
    description: 'View the rent ledger and reports, and download CSV files.',
  },
  {
    key: 'team.manage',
    label: 'Team',
    description: 'See team members and change their roles and access.',
  },
  {
    key: 'settings.manage',
    label: 'Settings & activity log',
    description: 'Change portfolio settings and read the activity log.',
  },
  {
    key: 'records.delete',
    label: 'Delete records',
    description: 'Delete properties, rooms, tenants, leases, invoices and other records.',
  },
  {
    key: 'payments.void',
    label: 'Void payments',
    description: 'Void a payment recorded by mistake.',
  },
];

const PERMISSION_KEYS = PERMISSIONS.map((item) => item.key);

// The old manager access set, used when a user has no saved list.
const DEFAULT_MANAGER_PERMISSIONS = [
  'properties.manage',
  'tenants.manage',
  'billing.manage',
  'operations.manage',
  'reports.view',
];

function permissionByKey(key) {
  return PERMISSIONS.find((item) => item.key === key) || null;
}

// Saved as a JSON array in users.permissions. Null means "use the default".
function parsePermissions(raw) {
  if (Array.isArray(raw)) return raw.filter((key) => PERMISSION_KEYS.includes(key));
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((key) => PERMISSION_KEYS.includes(key));
  } catch (error) {
    return null;
  }
}

function resolvePermissions(user) {
  if (!user) return [];
  if (user.role === 'owner') return PERMISSION_KEYS.slice();
  const saved = parsePermissions(user.permissions);
  return saved === null ? DEFAULT_MANAGER_PERMISSIONS.slice() : saved;
}

function userCan(user, key) {
  if (!user) return false;
  if (user.role === 'owner') return true;
  return resolvePermissions(user).includes(key);
}

function cleanPermissionInput(input) {
  const list = Array.isArray(input) ? input : (input === undefined || input === null ? [] : [input]);
  return PERMISSION_KEYS.filter((key) => list.includes(key));
}

// Which capability a request needs. Null means any signed-in member may use it.
// An array means any one of the listed capabilities is enough.
function requiredPermission(method, pathname) {
  const p = String(pathname || '/').replace(/\/+$/, '') || '/';

  if (p === '/team' || p.startsWith('/team/')) return 'team.manage';
  if (p === '/settings' || p.startsWith('/settings/') || p === '/activity') return 'settings.manage';

  if (/^\/properties\/[^/]+\/units\/[^/]+\/delete$/.test(p)) return 'records.delete';
  if (/^\/(properties|tenants|leases|maintenance)\/[^/]+\/(delete|void)$/.test(p)) {
    return p.endsWith('/void') ? 'payments.void' : 'records.delete';
  }

  if (p === '/properties' || p.startsWith('/properties/')) return 'properties.manage';
  // The Tenants page holds the rent ledger. Ledger viewers may read the pages,
  // but only tenant managers can add or edit tenants.
  if (p === '/tenants' || p.startsWith('/tenants/')) {
    const id = Number(p.split('/')[2]);
    const readOnly = method === 'GET' && p !== '/tenants/new' && !(id >= 1 && p.endsWith('/edit'));
    return readOnly ? ['tenants.manage', 'reports.view'] : 'tenants.manage';
  }
  if (p === '/leases' || p.startsWith('/leases/')) return 'tenants.manage';

  // Voiding a rent payment needs the void task. Other payment work is billing work.
  if (/^\/ledger\/payments\/[^/]+\/void$/.test(p)) return 'payments.void';
  if (p.startsWith('/ledger/payments')) return 'billing.manage';
  if (/^\/ledger\/leases\/[^/]+\/position$/.test(p)) return 'billing.manage';
  if (p === '/ledger' || p.startsWith('/ledger/')) return 'reports.view';

  if (p === '/reports' || p.startsWith('/reports/')) return 'reports.view';
  if (p === '/maintenance' || p.startsWith('/maintenance/')) return 'operations.manage';
  return null;
}

module.exports = {
  PERMISSIONS,
  PERMISSION_KEYS,
  DEFAULT_MANAGER_PERMISSIONS,
  permissionByKey,
  parsePermissions,
  resolvePermissions,
  userCan,
  cleanPermissionInput,
  requiredPermission,
};
