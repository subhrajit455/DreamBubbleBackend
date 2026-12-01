const mongoose = require('mongoose');
const User = require('../models/User');
const Outlet = require('../models/Outlet');
const crypto = require('crypto');
const { OUTLET_PUBLIC_FIELDS } = require('../middleware/authMiddleware');
const { VAIS_FOLDERS, uploadImage, ensureFolder } = require('../lib/vaisBucket');
const { cleanupReplacedImage, rollbackUploadedImage, safeDeleteVaisFile } = require('../lib/imageLifecycle');

// Generate simple HMAC token
const generateToken = (userId, role) => {
  const payload = `${userId}:${role}:${Date.now()}`;
  const secret = process.env.JWT_SECRET || 'dream-bubbles-secure-token-key-2026';
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return Buffer.from(`${payload}:${signature}`).toString('base64');
};

const formatAuthUser = (user) => {
  if (!user) return null;
  const plain = user.toObject ? user.toObject() : { ...user };
  return {
    _id: plain._id,
    name: plain.name,
    email: plain.email,
    phone: plain.phone || '',
    role: plain.role,
    isActive: plain.isActive !== false,
    outlet: plain.outlet || null,
    avatarUrl: plain.avatarUrl || '',
    avatarFileId: plain.avatarFileId || null,
  };
};

// Seed default users if missing or update existing accounts
const seedDefaultUsers = async () => {
  try {
    // 1. Admin account
    const existingAdmin = await User.findOne({ email: 'admin@dreambubbles.com' });
    if (!existingAdmin) {
      await User.create({
        name: 'Operations Admin',
        email: 'admin@dreambubbles.com',
        phone: '+91 98765 43210',
        passwordHash: User.hashPassword('admin123'),
        role: 'admin',
        isActive: true,
      });
      console.log('✅ Default admin account created: admin@dreambubbles.com / admin123');
    } else if (existingAdmin.role !== 'admin' || existingAdmin.isActive === false) {
      existingAdmin.role = 'admin';
      existingAdmin.isActive = true;
      await existingAdmin.save();
    }

    // 2. Customer account
    const existingCustomer = await User.findOne({ email: 'customer@dreambubbles.com' });
    if (!existingCustomer) {
      await User.create({
        name: 'Demo Customer',
        email: 'customer@dreambubbles.com',
        phone: '+91 91234 56789',
        passwordHash: User.hashPassword('customer123'),
        role: 'customer',
        isActive: true,
      });
      console.log('✅ Default customer account created: customer@dreambubbles.com / customer123');
    } else if (existingCustomer.isActive === false) {
      existingCustomer.isActive = true;
      await existingCustomer.save();
    }

    // 3. Outlet Manager account (linked to first active branch)
    const firstOutlet =
      (await Outlet.findOne({ isActive: true }).sort({ createdAt: 1 })) ||
      (await Outlet.findOne().sort({ createdAt: 1 }));

    const existingOutletUser = await User.findOne({ email: 'outlet@dreambubbles.com' });
    if (!existingOutletUser) {
      await User.create({
        name: firstOutlet ? `${firstOutlet.name} Manager` : 'Flagship Outlet Manager',
        email: 'outlet@dreambubbles.com',
        phone: firstOutlet?.phone || '+91 98201 23456',
        passwordHash: User.hashPassword('outlet123'),
        role: 'outlet',
        outlet: firstOutlet?._id || null,
        isActive: true,
      });
      console.log(`✅ Default outlet account created: outlet@dreambubbles.com / outlet123 (${firstOutlet?.name || 'General'})`);
    } else {
      let needsSave = false;
      if (existingOutletUser.role !== 'outlet') {
        existingOutletUser.role = 'outlet';
        needsSave = true;
      }
      if (firstOutlet && (!existingOutletUser.outlet || existingOutletUser.outlet.toString() !== firstOutlet._id.toString())) {
        existingOutletUser.outlet = firstOutlet._id;
        needsSave = true;
      }
      if (existingOutletUser.isActive === false) {
        existingOutletUser.isActive = true;
        needsSave = true;
      }
      if (needsSave) {
        await existingOutletUser.save();
        console.log(`🔄 Re-linked outlet account to branch: outlet@dreambubbles.com (${firstOutlet?.name || 'Updated'})`);
      }
    }
  } catch (err) {
    console.error('Error seeding default users:', err.message);
  }
};

// Call on startup
seedDefaultUsers();

// @desc    Login user (admin, outlet, or customer)
// @route   POST /api/auth/login
exports.login = async (req, res) => {
  try {
    const { identifier, email, password } = req.body;
    const searchEmail = (identifier || email || '').trim().toLowerCase();

    if (!searchEmail || !password) {
      return res.status(400).json({
        success: false,
        message: 'Please provide both email/identifier and password',
      });
    }

    // Defensive DB lookup in case of transient DB delay/reconnect
    let user = null;
    const isDbConnected = mongoose.connection.readyState === 1;
    if (isDbConnected) {
      try {
        user = await User.findOne({
          $or: [{ email: searchEmail }, { phone: searchEmail }],
        })
          .maxTimeMS(4000)
          .populate('outlet', OUTLET_PUBLIC_FIELDS);
      } catch (dbErr) {
        console.warn('MongoDB query warning during login:', dbErr.message);
      }
    }

    if (!user || !user.verifyPassword(password)) {
      // Fallback for hardcoded demo credentials if DB seed hasn't completed or DB is reconnecting
      if (searchEmail === 'admin@dreambubbles.com' && password === 'admin123') {
        const token = generateToken('fallback-admin', 'admin');
        return res.json({
          success: true,
          token,
          user: {
            _id: 'admin-fallback',
            name: 'Operations Admin',
            email: 'admin@dreambubbles.com',
            phone: '+91 98765 43210',
            role: 'admin',
            outlet: null,
          },
        });
      }

      if (searchEmail === 'customer@dreambubbles.com' && password === 'customer123') {
        const token = generateToken('fallback-customer', 'customer');
        return res.json({
          success: true,
          token,
          user: {
            _id: 'customer-fallback',
            name: 'Demo Customer',
            email: 'customer@dreambubbles.com',
            phone: '+91 91234 56789',
            role: 'customer',
            outlet: null,
          },
        });
      }

      if (searchEmail === 'outlet@dreambubbles.com' && password === 'outlet123') {
        if (isDbConnected) {
          try {
            const firstOutlet =
              (await Outlet.findOne({ isActive: true }).maxTimeMS(3000).sort({ createdAt: 1 })) ||
              (await Outlet.findOne().maxTimeMS(3000).sort({ createdAt: 1 }));
            if (firstOutlet) {
              let demoOutletUser = await User.findOne({ email: 'outlet@dreambubbles.com' }).maxTimeMS(3000);
              if (!demoOutletUser) {
                demoOutletUser = await User.create({
                  name: `${firstOutlet.name} Manager`,
                  email: 'outlet@dreambubbles.com',
                  phone: firstOutlet.phone || '+91 98201 23456',
                  passwordHash: User.hashPassword('outlet123'),
                  role: 'outlet',
                  outlet: firstOutlet._id,
                });
              } else if (!demoOutletUser.outlet) {
                demoOutletUser.outlet = firstOutlet._id;
                await demoOutletUser.save();
              }
              const populated = await User.findById(demoOutletUser._id)
                .select('-passwordHash')
                .populate('outlet', OUTLET_PUBLIC_FIELDS);
              const token = generateToken(populated._id.toString(), populated.role);
              return res.json({
                success: true,
                token,
                user: formatAuthUser(populated),
              });
            }
          } catch (outletFallbackErr) {
            console.warn('Outlet fallback DB check:', outletFallbackErr.message);
          }
        }

        // Resilient in-memory fallback for outlet demo if DB outlet record not found
        const token = generateToken('fallback-outlet', 'outlet');
        return res.json({
          success: true,
          token,
          user: {
            _id: 'outlet-fallback',
            name: 'Flagship Outlet Manager',
            email: 'outlet@dreambubbles.com',
            phone: '+91 98201 23456',
            role: 'outlet',
            outlet: {
              _id: 'outlet-demo-flagship',
              name: 'Dream Bubbles - Bandra Flagship',
              city: 'Mumbai',
              phone: '+91 98201 23456',
              whatsappNumber: '+91 98201 23456',
              address: 'Shop 4, Linking Road, Bandra West, Mumbai 400050',
              isActive: true,
            },
          },
        });
      }

      return res.status(401).json({
        success: false,
        message: 'Invalid credentials. Please verify your email and password.',
      });
    }

    if (user.isActive === false) {
      return res.status(403).json({
        success: false,
        message: 'This account is deactivated. Please contact an administrator.',
      });
    }

    // Re-link demo outlet user if database was re-seeded without user re-link
    if (user.role === 'outlet' && !user.outlet) {
      if (user.email === 'outlet@dreambubbles.com') {
        const fallbackOutlet =
          (await Outlet.findOne({ isActive: true }).sort({ createdAt: 1 })) ||
          (await Outlet.findOne().sort({ createdAt: 1 }));
        if (fallbackOutlet) {
          user.outlet = fallbackOutlet._id;
          await user.save();
          await user.populate('outlet', OUTLET_PUBLIC_FIELDS);
        }
      }
      if (!user.outlet) {
        return res.status(403).json({
          success: false,
          message: 'No outlet is assigned to this account. Please contact an administrator.',
        });
      }
    }

    const token = generateToken(user._id.toString(), user.role);

    res.json({
      success: true,
      token,
      user: formatAuthUser(user),
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
};

// @desc    Register a new customer account
// @route   POST /api/auth/register
exports.register = async (req, res) => {
  try {
    const { name, email, phone, password } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({
        success: false,
        message: 'Please provide name, email, and password.',
      });
    }

    const cleanEmail = email.trim().toLowerCase();

    const existing = await User.findOne({ email: cleanEmail });
    if (existing) {
      return res.status(400).json({
        success: false,
        message: 'An account with this email already exists.',
      });
    }

    const newUser = await User.create({
      name: name.trim(),
      email: cleanEmail,
      phone: (phone || '').trim(),
      passwordHash: User.hashPassword(password),
      role: 'customer',
      outlet: null,
    });

    const token = generateToken(newUser._id.toString(), newUser.role);

    res.status(201).json({
      success: true,
      token,
      user: formatAuthUser(newUser),
    });
  } catch (err) {
    console.error('Registration error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
};

// @desc    Get current user profile
// @route   GET /api/auth/me (protected by requireAuth)
exports.getMe = async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Not authenticated' });
    }
    res.json({ success: true, user: formatAuthUser(req.user) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const ALLOWED_AVATAR_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);

const hasValidImageSignature = (buffer, mimeType) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  if (mimeType === 'image/jpeg') return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (mimeType === 'image/png') {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  }
  if (mimeType === 'image/webp') {
    return buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  }
  return false;
};

// @desc    Upload or replace current user's profile avatar via VaisBucket
// @route   POST /api/auth/avatar (protected by requireAuth)
exports.uploadAvatar = async (req, res) => {
  let uploadedFileId = null;
  try {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Not authenticated' });
    }

    const file = req.file || (Array.isArray(req.files) ? req.files[0] : null);
    if (!file) {
      return res.status(400).json({
        success: false,
        message: 'Please attach an image file (JPEG, PNG, or WebP, max 5 MB).',
      });
    }

    if (!ALLOWED_AVATAR_MIME.has(file.mimetype)) {
      return res.status(400).json({
        success: false,
        message: 'Unsupported file type. Only JPEG, PNG, and WebP images are allowed.',
      });
    }

    if (file.size > MAX_AVATAR_BYTES) {
      return res.status(400).json({
        success: false,
        message: 'Image exceeds the maximum allowed size of 5 MB.',
      });
    }

    if (!hasValidImageSignature(file.buffer, file.mimetype)) {
      return res.status(400).json({
        success: false,
        message: 'File content is not a valid JPEG, PNG, or WebP image.',
      });
    }

    const folderId = await ensureFolder(VAIS_FOLDERS.AVATARS);
    const result = await uploadImage(file.buffer, file.originalname, folderId, file.mimetype);
    uploadedFileId = result.fileId;

    const previousFileId = req.user.avatarFileId || null;

    if (mongoose.Types.ObjectId.isValid(req.user._id)) {
      const updatedUser = await User.findByIdAndUpdate(
        req.user._id,
        { avatarUrl: result.fileUrl, avatarFileId: result.fileId },
        { new: true }
      )
        .select('-passwordHash')
        .populate('outlet', OUTLET_PUBLIC_FIELDS);

      if (!updatedUser) {
        await rollbackUploadedImage(uploadedFileId, 'User avatar update');
        return res.status(404).json({ success: false, message: 'User not found' });
      }

      await cleanupReplacedImage(previousFileId, result.fileId, 'User avatar replaced');

      return res.status(200).json({
        success: true,
        message: 'Profile picture updated successfully.',
        user: formatAuthUser(updatedUser),
      });
    }

    // Fallback in-memory demo user
    const updatedFallbackUser = {
      ...req.user,
      avatarUrl: result.fileUrl,
      avatarFileId: result.fileId,
    };
    return res.status(200).json({
      success: true,
      message: 'Profile picture updated successfully.',
      user: formatAuthUser(updatedFallbackUser),
    });
  } catch (err) {
    if (uploadedFileId) {
      await rollbackUploadedImage(uploadedFileId, 'User avatar error');
    }
    const status = err.statusCode || err.status || 500;
    return res.status(status).json({
      success: false,
      message: err.message || 'Failed to upload profile picture.',
    });
  }
};

// @desc    Delete current user's profile avatar
// @route   DELETE /api/auth/avatar (protected by requireAuth)
exports.deleteAvatar = async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Not authenticated' });
    }

    const previousFileId = req.user.avatarFileId || null;

    if (mongoose.Types.ObjectId.isValid(req.user._id)) {
      const updatedUser = await User.findByIdAndUpdate(
        req.user._id,
        { avatarUrl: '', avatarFileId: null },
        { new: true }
      )
        .select('-passwordHash')
        .populate('outlet', OUTLET_PUBLIC_FIELDS);

      if (previousFileId) {
        await safeDeleteVaisFile(previousFileId, 'User avatar removed');
      }

      return res.json({
        success: true,
        message: 'Profile picture removed.',
        user: formatAuthUser(updatedUser || { ...req.user, avatarUrl: '', avatarFileId: null }),
      });
    }

    if (previousFileId) {
      await safeDeleteVaisFile(previousFileId, 'User avatar removed');
    }

    return res.json({
      success: true,
      message: 'Profile picture removed.',
      user: formatAuthUser({ ...req.user, avatarUrl: '', avatarFileId: null }),
    });
  } catch (err) {
    const status = err.statusCode || err.status || 500;
    return res.status(status).json({
      success: false,
      message: err.message || 'Failed to remove profile picture.',
    });
  }
};
