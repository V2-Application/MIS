/**
 * RBAC middleware factory.
 * requirePermission('planogram:export') → checks req.user.permissions array.
 * requireAny(['data_ops:sync', 'admin:manage']) → passes if user has ANY of the listed perms.
 */

function requirePermission(permission) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (!req.user.permissions?.includes(permission)) {
      return res.status(403).json({
        error: 'Insufficient permissions',
        required: permission,
      });
    }
    next();
  };
}

function requireAny(permissions) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    const has = permissions.some(p => req.user.permissions?.includes(p));
    if (!has) {
      return res.status(403).json({
        error: 'Insufficient permissions',
        required: permissions,
      });
    }
    next();
  };
}

module.exports = { requirePermission, requireAny };
