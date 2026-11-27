const { z } = require('zod');
const mongoose = require('mongoose');
const User = require('../models/User');
const Outlet = require('../models/Outlet');
const { validateWithSchema } = require('../lib/validateRequest');
const { OUTLET_PUBLIC_FIELDS } = require('../middleware/authMiddleware');

const createOutletUserSchema = z.object({
  name: z
    .string({ required_error: 'Manager name is required' })
    .trim()
    .min(2, 'Manager name must be at least 2 characters')
    .max(100, 'Manager name cannot exceed 100 characters'),
  email: z
    .string({ required_error: 'Email address is required' })
    .trim()
    .toLowerCase()
    .email('Please enter a valid email address'),
  phone: z.string().trim().max(30, 'Phone number is too long').optional().default(''),
  password: z
    .string({ required_error: 'Password is required' })
    .min(6, 'Password must be at least 6 characters')
    .max(100, 'Password cannot exceed 100 characters'),
  outletId: z
    .string({ required_error: 'Assigned outlet is required' })
    .trim()
    .refine((val) => mongoose.Types.ObjectId.isValid(val), 'Please select a valid outlet'),
  isActive: z.boolean().optional().default(true),
});

const updateOutletUserSchema = z.object({
  name: z
    .string({ required_error: 'Manager name is required' })
    .trim()
    .min(2, 'Manager name must be at least 2 characters')
    .max(100, 'Manager name cannot exceed 100 characters'),
  email: z
    .string({ required_error: 'Email address is required' })
    .trim()
    .toLowerCase()
    .email('Please enter a valid email address'),
  phone: z.string().trim().max(30, 'Phone number is too long').optional().default(''),
  password: z
    .string()
    .optional()
    .refine(
      (val) => !val || val.length >= 6,
      'New password must be at least 6 characters'
    ),
  outletId: z
    .string({ required_error: 'Assigned outlet is required' })
    .trim()
    .refine((val) => mongoose.Types.ObjectId.isValid(val), 'Please select a valid outlet'),
  isActive: z.boolean().optional().default(true),
});

const formatOutletUser = (user) => {
  const plain = user.toObject ? user.toObject() : { ...user };
  delete plain.passwordHash;
  return plain;
};

// ADMIN: GET /api/admin/outlet-users
// Optional query: ?outletId=...
exports.getOutletUsers = async (req, res) => {
  try {
    const { outletId } = req.query;
    const query = { role: 'outlet' };

    if (outletId && outletId !== 'all') {
      if (!mongoose.Types.ObjectId.isValid(outletId)) {
        return res.status(400).json({ success: false, message: 'Invalid outlet ID' });
      }
      query.outlet = outletId;
    }

    const users = await User.find(query)
      .select('-passwordHash')
      .populate('outlet', OUTLET_PUBLIC_FIELDS)
      .sort({ createdAt: -1 });

    res.json({ success: true, count: users.length, data: users.map(formatOutletUser) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ADMIN: POST /api/admin/outlet-users
exports.createOutletUser = async (req, res) => {
  try {
    const parsed = validateWithSchema(createOutletUserSchema, req.body);
    if (!parsed.ok) {
      return res.status(400).json({
        success: false,
        message: parsed.message,
        errors: parsed.errors,
      });
    }

    const { name, email, phone, password, outletId, isActive } = parsed.data;

    const outlet = await Outlet.findById(outletId);
    if (!outlet) {
      return res.status(404).json({
        success: false,
        message: 'Assigned outlet not found.',
        errors: { outletId: 'Selected outlet does not exist.' },
      });
    }

    const existing = await User.findOne({ email });
    if (existing) {
      return res.status(400).json({
        success: false,
        message: 'An account with this email already exists.',
        errors: { email: 'This email address is already registered.' },
      });
    }

    const created = await User.create({
      name,
      email,
      phone,
      passwordHash: User.hashPassword(password),
      role: 'outlet',
      outlet: outlet._id,
      isActive,
    });

    const populated = await User.findById(created._id)
      .select('-passwordHash')
      .populate('outlet', OUTLET_PUBLIC_FIELDS);

    res.status(201).json({
      success: true,
      message: `Outlet login created for ${outlet.name}`,
      data: formatOutletUser(populated),
    });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

// ADMIN: PUT /api/admin/outlet-users/:id
exports.updateOutletUser = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid user ID' });
    }

    const existing = await User.findOne({ _id: req.params.id, role: 'outlet' });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Outlet account not found' });
    }

    // Fast path: inline isActive toggle
    const isStatusToggleOnly =
      Object.keys(req.body).length === 1 &&
      Object.prototype.hasOwnProperty.call(req.body, 'isActive');

    if (isStatusToggleOnly) {
      if (typeof req.body.isActive !== 'boolean') {
        return res.status(400).json({
          success: false,
          message: 'isActive must be a boolean',
          errors: { isActive: 'Invalid toggle value' },
        });
      }
      const toggled = await User.findByIdAndUpdate(
        req.params.id,
        { isActive: req.body.isActive },
        { new: true }
      )
        .select('-passwordHash')
        .populate('outlet', OUTLET_PUBLIC_FIELDS);

      return res.json({
        success: true,
        message: `Outlet account ${req.body.isActive ? 'activated' : 'suspended'}.`,
        data: formatOutletUser(toggled),
      });
    }

    const parsed = validateWithSchema(updateOutletUserSchema, req.body);
    if (!parsed.ok) {
      return res.status(400).json({
        success: false,
        message: parsed.message,
        errors: parsed.errors,
      });
    }

    const { name, email, phone, password, outletId, isActive } = parsed.data;

    const outlet = await Outlet.findById(outletId);
    if (!outlet) {
      return res.status(404).json({
        success: false,
        message: 'Assigned outlet not found.',
        errors: { outletId: 'Selected outlet does not exist.' },
      });
    }

    const emailDup = await User.findOne({ email, _id: { $ne: req.params.id } });
    if (emailDup) {
      return res.status(400).json({
        success: false,
        message: 'Another account already uses this email.',
        errors: { email: 'Another account already uses this email.' },
      });
    }

    const updatePayload = {
      name,
      email,
      phone,
      outlet: outlet._id,
      isActive,
    };

    if (password && password.trim()) {
      updatePayload.passwordHash = User.hashPassword(password);
    }

    const updated = await User.findByIdAndUpdate(req.params.id, updatePayload, {
      new: true,
      runValidators: true,
    })
      .select('-passwordHash')
      .populate('outlet', OUTLET_PUBLIC_FIELDS);

    res.json({
      success: true,
      message: 'Outlet account updated successfully',
      data: formatOutletUser(updated),
    });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

// ADMIN: DELETE /api/admin/outlet-users/:id
exports.deleteOutletUser = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid user ID' });
    }

    const deleted = await User.findOneAndDelete({ _id: req.params.id, role: 'outlet' });
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Outlet account not found' });
    }

    res.json({
      success: true,
      message: `Removed outlet login "${deleted.email}".`,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
