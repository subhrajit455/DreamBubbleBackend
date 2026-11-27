const crypto = require('crypto');
const mongoose = require('mongoose');
const User = require('../models/User');

const getSecret = () => process.env.JWT_SECRET || 'dream-bubbles-secure-token-key-2026';

const OUTLET_PUBLIC_FIELDS =
  'name code city address phone whatsappNumber openingHours isActive imageUrl tags location mapsUrl';

/**
 * Verifies the Bearer HMAC token issued by /api/auth/login or /api/auth/register
 * and attaches the authenticated user (with populated outlet) to req.user.
 */
exports.requireAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required. Please sign in.',
      });
    }

    const rawToken = authHeader.slice(7).trim();
    if (!rawToken) {
      return res.status(401).json({
        success: false,
        message: 'Authentication token is missing.',
      });
    }

    let decoded;
    try {
      decoded = Buffer.from(rawToken, 'base64').toString('utf8');
    } catch {
      return res.status(401).json({ success: false, message: 'Invalid token encoding.' });
    }

    const parts = decoded.split(':');
    if (parts.length !== 4) {
      return res.status(401).json({ success: false, message: 'Malformed authentication token.' });
    }

    const [userId, tokenRole, issuedAt, providedSig] = parts;
    const payload = `${userId}:${tokenRole}:${issuedAt}`;
    const expectedSig = crypto
      .createHmac('sha256', getSecret())
      .update(payload)
      .digest('hex');

    const providedBuf = Buffer.from(providedSig, 'hex');
    const expectedBuf = Buffer.from(expectedSig, 'hex');

    if (
      providedBuf.length === 0 ||
      providedBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return res.status(401).json({ success: false, message: 'Invalid authentication token.' });
    }

    if (mongoose.Types.ObjectId.isValid(userId)) {
      const user = await User.findById(userId)
        .select('-passwordHash')
        .populate('outlet', OUTLET_PUBLIC_FIELDS);
      if (!user || user.isActive === false) {
        return res.status(401).json({ success: false, message: 'User account not active.' });
      }
      req.user = user;
      return next();
    }

    if (userId === 'fallback-admin' || userId === 'fallback-customer') {
      req.user = {
        _id: userId,
        name: userId === 'fallback-admin' ? 'Operations Admin' : 'Demo Customer',
        email: userId === 'fallback-admin' ? 'admin@dreambubbles.com' : 'customer@dreambubbles.com',
        role: tokenRole,
        outlet: null,
      };
      return next();
    }

    return res.status(401).json({ success: false, message: 'Invalid authentication subject.' });
  } catch (err) {
    return res.status(401).json({ success: false, message: 'Authentication failed.' });
  }
};

/**
 * Ensures the authenticated user has the 'admin' role (returns 403 otherwise).
 */
exports.requireAdmin = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      message: 'Authentication required.',
    });
  }

  if (req.user.role !== 'admin') {
    return res.status(403).json({
      success: false,
      message: 'Forbidden: Admin access required.',
    });
  }

  return next();
};

/**
 * Ensures the authenticated user is either an 'outlet' manager (with a valid assigned outlet)
 * or an 'admin'. Attaches req.userOutletId for outlet users.
 */
exports.requireOutletOrAdmin = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      message: 'Authentication required.',
    });
  }

  if (req.user.role === 'admin') {
    return next();
  }

  if (req.user.role === 'outlet') {
    const assignedOutletId = req.user.outlet?._id || req.user.outlet;
    if (!assignedOutletId || !mongoose.Types.ObjectId.isValid(assignedOutletId)) {
      return res.status(403).json({
        success: false,
        message: 'No outlet assigned to this account. Please contact an administrator.',
      });
    }
    req.userOutletId = String(assignedOutletId);
    return next();
  }

  return res.status(403).json({
    success: false,
    message: 'Forbidden: Outlet or Admin access required.',
  });
};

/**
 * Resolves the authorized outlet ID for outlet-scoped routes.
 * - For 'outlet' users: always enforces their assigned outlet and rejects mismatches with 403.
 * - For 'admin' users: uses explicitOutletId if provided (validating ObjectId), or null.
 */
exports.resolveScopedOutletId = (req, explicitOutletId = null) => {
  if (req.user?.role === 'outlet') {
    const ownId = String(req.user.outlet?._id || req.user.outlet || '');
    if (!ownId || !mongoose.Types.ObjectId.isValid(ownId)) {
      const err = new Error('No outlet assigned to this account. Please contact an administrator.');
      err.statusCode = 403;
      throw err;
    }
    if (
      explicitOutletId &&
      explicitOutletId !== 'all' &&
      String(explicitOutletId) !== ownId
    ) {
      const err = new Error('Forbidden: You can only access your assigned outlet.');
      err.statusCode = 403;
      throw err;
    }
    return ownId;
  }

  if (explicitOutletId && explicitOutletId !== 'all') {
    if (!mongoose.Types.ObjectId.isValid(explicitOutletId)) {
      const err = new Error('Invalid outlet ID.');
      err.statusCode = 400;
      throw err;
    }
    return String(explicitOutletId);
  }

  return null;
};

exports.OUTLET_PUBLIC_FIELDS = OUTLET_PUBLIC_FIELDS;
