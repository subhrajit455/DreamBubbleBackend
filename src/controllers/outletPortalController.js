const { z } = require('zod');
const mongoose = require('mongoose');
const Outlet = require('../models/Outlet');
const Product = require('../models/Product');
const Category = require('../models/Category');
const Inventory = require('../models/Inventory');
const Order = require('../models/Order');
const { validateWithSchema } = require('../lib/validateRequest');
const { resolveScopedOutletId } = require('../middleware/authMiddleware');
const { attachResolvedImageUrl } = require('../lib/imageLifecycle');
const {
  isValidCoordPair,
  buildGoogleMapsSearchUrl,
  normalizeIndianWhatsApp,
  buildWhatsAppDigits,
} = require('../lib/geoUtils');

const VALID_ORDER_STATUSES = [
  'Pending',
  'Confirmed',
  'Preparing',
  'Out for Delivery',
  'Delivered',
  'Cancelled',
];

const createOutletOrderSchema = z
  .object({
    customerName: z
      .string({ required_error: 'Customer name is required' })
      .trim()
      .min(2, 'Customer name must be at least 2 characters')
      .max(100, 'Customer name cannot exceed 100 characters'),
    customerPhone: z
      .string({ required_error: 'Customer phone is required' })
      .trim()
      .min(7, 'Please enter a valid phone number')
      .max(25, 'Phone number is too long'),
    customerAddress: z.string().trim().max(300).optional().default(''),
    orderType: z.enum(['Delivery', 'Takeaway', 'Dine-In']).default('Takeaway'),
    channel: z.enum(['Call', 'WhatsApp', 'Online']).default('Call'),
    deliveryFee: z.coerce.number().min(0).max(1000).optional().default(0),
    specialInstructions: z.string().trim().max(400).optional().default(''),
    initialStatus: z.enum(['Pending', 'Confirmed', 'Preparing']).optional().default('Confirmed'),
    items: z
      .array(
        z.object({
          productId: z
            .string()
            .trim()
            .refine((val) => mongoose.Types.ObjectId.isValid(val), 'Invalid product ID'),
          quantity: z.coerce.number().int().min(1, 'Quantity must be at least 1').max(99),
          sweetness: z.string().trim().max(30).optional().default('70%'),
          ice: z.string().trim().max(30).optional().default('Less Ice'),
        })
      )
      .min(1, 'Please add at least one item to the order'),
  })
  .refine(
    (data) => data.orderType !== 'Delivery' || (data.customerAddress && data.customerAddress.trim().length > 0),
    {
      message: 'Delivery address is required for delivery orders.',
      path: ['customerAddress'],
    }
  );

const updateInventorySchema = z.object({
  stockQuantity: z.coerce.number().int().min(0).max(100000).optional(),
  lowStockThreshold: z.coerce.number().int().min(0).max(10000).optional(),
  isOutOfStock: z.boolean().optional(),
});

const batchInventorySchema = z.object({
  updates: z
    .array(
      z.object({
        id: z
          .string()
          .trim()
          .refine((val) => mongoose.Types.ObjectId.isValid(val), 'Invalid inventory record ID'),
        stockQuantity: z.coerce.number().int().min(0).max(100000).optional(),
        lowStockThreshold: z.coerce.number().int().min(0).max(10000).optional(),
        isOutOfStock: z.boolean().optional(),
      })
    )
    .min(1, 'At least one inventory update is required'),
});

const updateOutletProfileSchema = z.object({
  isActive: z.boolean().optional(),
  openingHours: z
    .string()
    .trim()
    .min(3, 'Opening hours cannot be empty')
    .max(80, 'Opening hours cannot exceed 80 characters')
    .optional(),
  phone: z
    .string()
    .trim()
    .min(7, 'Phone number is required')
    .max(30, 'Phone number is too long')
    .optional(),
  whatsappNumber: z
    .string()
    .trim()
    .min(7, 'WhatsApp number is required')
    .max(30, 'WhatsApp number is too long')
    .optional(),
  tags: z
    .union([z.array(z.string().trim().min(1)), z.string()])
    .optional(),
});

const normalizeOutletDoc = (outlet) => {
  const plain = outlet.toObject ? outlet.toObject() : { ...outlet };
  const lat =
    plain.location?.lat !== undefined && plain.location?.lat !== null
      ? Number(plain.location.lat)
      : null;
  const lng =
    plain.location?.lng !== undefined && plain.location?.lng !== null
      ? Number(plain.location.lng)
      : null;
  const hasValidLocation = isValidCoordPair(lat, lng);
  return {
    ...plain,
    location: hasValidLocation ? { lat, lng } : { lat: null, lng: null },
    mapsUrl: plain.mapsUrl || (hasValidLocation ? buildGoogleMapsSearchUrl(lat, lng) : ''),
  };
};

const getRequiredOutletId = (req) => {
  const explicit = req.query?.outletId || req.body?.outletId || null;
  const scoped = resolveScopedOutletId(req, explicit);
  if (!scoped) {
    const err = new Error('Please specify an outletId.');
    err.statusCode = 400;
    throw err;
  }
  return scoped;
};

const generateUniqueOrderNumber = async () => {
  for (let i = 0; i < 6; i += 1) {
    const candidate = `DB-${Math.floor(1000 + Math.random() * 9000)}`;
    const exists = await Order.exists({ orderNumber: candidate });
    if (!exists) return candidate;
  }
  return `DB-${Date.now().toString().slice(-6)}`;
};

// GET /api/outlet/dashboard
exports.getOutletDashboard = async (req, res) => {
  try {
    const outletId = getRequiredOutletId(req);
    const outlet = await Outlet.findById(outletId);
    if (!outlet) {
      return res.status(404).json({ success: false, message: 'Outlet not found' });
    }

    const outletObjectId = new mongoose.Types.ObjectId(outletId);
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const [
      totalOrders,
      revenueResult,
      todayStats,
      statusCounts,
      channelCounts,
      inventoryRecords,
      recentOrders,
      topProducts,
    ] = await Promise.all([
      Order.countDocuments({ outlet: outletObjectId }),
      Order.aggregate([
        { $match: { outlet: outletObjectId, status: { $ne: 'Cancelled' } } },
        { $group: { _id: null, totalRevenue: { $sum: '$totalAmount' } } },
      ]),
      Order.aggregate([
        {
          $match: {
            outlet: outletObjectId,
            createdAt: { $gte: startOfToday },
            status: { $ne: 'Cancelled' },
          },
        },
        {
          $group: {
            _id: null,
            todayRevenue: { $sum: '$totalAmount' },
            todayOrders: { $sum: 1 },
          },
        },
      ]),
      Order.aggregate([
        { $match: { outlet: outletObjectId } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      Order.aggregate([
        { $match: { outlet: outletObjectId, status: { $ne: 'Cancelled' } } },
        { $group: { _id: '$channel', count: { $sum: 1 }, revenue: { $sum: '$totalAmount' } } },
      ]),
      Inventory.find({ outlet: outletObjectId }).populate('product', 'deletedAt isAvailable'),
      Order.find({ outlet: outletObjectId })
        .populate('outlet', 'name code city phone whatsappNumber')
        .sort({ createdAt: -1 })
        .limit(8),
      Order.aggregate([
        {
          $match: {
            outlet: outletObjectId,
            status: { $ne: 'Cancelled' },
            createdAt: { $gte: thirtyDaysAgo },
          },
        },
        { $unwind: '$items' },
        {
          $group: {
            _id: '$items.product',
            name: { $first: '$items.name' },
            quantitySold: { $sum: '$items.quantity' },
            revenue: { $sum: '$items.subtotal' },
          },
        },
        { $sort: { quantitySold: -1 } },
        { $limit: 5 },
      ]),
    ]);

    const statusMap = {
      Pending: 0,
      Confirmed: 0,
      Preparing: 0,
      'Out for Delivery': 0,
      Delivered: 0,
      Cancelled: 0,
    };
    statusCounts.forEach((s) => {
      if (statusMap[s._id] !== undefined) {
        statusMap[s._id] = s.count;
      }
    });

    const channelMap = {
      WhatsApp: { count: 0, revenue: 0 },
      Call: { count: 0, revenue: 0 },
      Online: { count: 0, revenue: 0 },
    };
    channelCounts.forEach((c) => {
      if (channelMap[c._id]) {
        channelMap[c._id] = { count: c.count, revenue: c.revenue };
      }
    });

    const activeInventory = inventoryRecords.filter((r) => r.product && !r.product.deletedAt);
    const outOfStockCount = activeInventory.filter(
      (r) => r.isOutOfStock || r.stockQuantity <= 0
    ).length;
    const lowStockCount = activeInventory.filter(
      (r) => r.isOutOfStock || r.stockQuantity <= r.lowStockThreshold
    ).length;

    const activeOrders =
      statusMap.Pending +
      statusMap.Confirmed +
      statusMap.Preparing +
      statusMap['Out for Delivery'];

    res.json({
      success: true,
      data: {
        outlet: normalizeOutletDoc(outlet),
        totalRevenue: revenueResult[0]?.totalRevenue || 0,
        todayRevenue: todayStats[0]?.todayRevenue || 0,
        todayOrders: todayStats[0]?.todayOrders || 0,
        totalOrders,
        activeOrders,
        pendingOrders: statusMap.Pending,
        lowStockCount,
        outOfStockCount,
        trackedItemsCount: activeInventory.length,
        statusBreakdown: statusMap,
        channelBreakdown: channelMap,
        recentOrders,
        topProducts,
      },
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

// GET /api/outlet/orders
exports.getOutletOrders = async (req, res) => {
  try {
    const outletId = getRequiredOutletId(req);
    const { status, channel, orderType, search, limit = 100 } = req.query;

    const query = { outlet: outletId };
    if (status && status !== 'all') query.status = status;
    if (channel && channel !== 'all') query.channel = channel;
    if (orderType && orderType !== 'all') query.orderType = orderType;
    if (search && search.trim()) {
      const q = search.trim();
      query.$or = [
        { orderNumber: { $regex: q, $options: 'i' } },
        { customerName: { $regex: q, $options: 'i' } },
        { customerPhone: { $regex: q, $options: 'i' } },
      ];
    }

    const parsedLimit = Math.min(250, Math.max(1, parseInt(limit, 10) || 100));
    const orders = await Order.find(query)
      .populate('outlet', 'name code city phone whatsappNumber address')
      .sort({ createdAt: -1 })
      .limit(parsedLimit);

    res.json({ success: true, count: orders.length, data: orders });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

// POST /api/outlet/orders (Walk-in / Phone order entry by outlet staff)
exports.createOutletOrder = async (req, res) => {
  try {
    const outletId = getRequiredOutletId(req);
    const outlet = await Outlet.findById(outletId);
    if (!outlet) {
      return res.status(404).json({ success: false, message: 'Outlet not found' });
    }

    const parsed = validateWithSchema(createOutletOrderSchema, req.body);
    if (!parsed.ok) {
      return res.status(400).json({
        success: false,
        message: parsed.message,
        errors: parsed.errors,
      });
    }

    const {
      customerName,
      customerPhone,
      customerAddress,
      orderType,
      channel,
      deliveryFee,
      specialInstructions,
      initialStatus,
      items,
    } = parsed.data;

    const productIds = [...new Set(items.map((i) => i.productId))];
    const [products, inventoryRecords] = await Promise.all([
      Product.find({ _id: { $in: productIds }, deletedAt: null }),
      Inventory.find({ outlet: outletId, product: { $in: productIds } }),
    ]);

    const productMap = new Map(products.map((p) => [p._id.toString(), p]));
    const inventoryMap = new Map(inventoryRecords.map((inv) => [inv.product.toString(), inv]));

    // Aggregate quantities per product for accurate stock verification
    const requestedQtyByProduct = new Map();
    for (const item of items) {
      const product = productMap.get(item.productId);
      if (!product) {
        return res.status(400).json({
          success: false,
          message: 'One or more selected products no longer exist.',
        });
      }
      if (!product.isAvailable) {
        return res.status(400).json({
          success: false,
          message: `"${product.name}" is currently disabled on the menu.`,
        });
      }
      if (
        Array.isArray(product.availableOutlets) &&
        !product.availableOutlets.some((id) => String(id) === String(outletId))
      ) {
        return res.status(400).json({
          success: false,
          message: `"${product.name}" is not offered at ${outlet.name}.`,
        });
      }

      const prevQty = requestedQtyByProduct.get(item.productId) || 0;
      requestedQtyByProduct.set(item.productId, prevQty + item.quantity);
    }

    for (const [prodId, totalRequested] of requestedQtyByProduct.entries()) {
      const inv = inventoryMap.get(prodId);
      const product = productMap.get(prodId);
      if (inv && (inv.isOutOfStock || inv.stockQuantity < totalRequested)) {
        return res.status(400).json({
          success: false,
          message:
            inv.isOutOfStock || inv.stockQuantity === 0
              ? `"${product.name}" is currently out of stock at this branch.`
              : `Only ${inv.stockQuantity} unit(s) of "${product.name}" remaining in stock.`,
        });
      }
    }

    let calculatedTotal = 0;
    let totalItems = 0;
    const formattedItems = items.map((item) => {
      const product = productMap.get(item.productId);
      const subtotal = Number(product.price) * item.quantity;
      calculatedTotal += subtotal;
      totalItems += item.quantity;
      return {
        product: product._id,
        name: product.name,
        price: product.price,
        quantity: item.quantity,
        sweetness: item.sweetness || '70%',
        ice: item.ice || 'Less Ice',
        subtotal,
      };
    });

    const appliedDeliveryFee = orderType === 'Delivery' ? Number(deliveryFee || 0) : 0;
    calculatedTotal += appliedDeliveryFee;

    const orderNumber = await generateUniqueOrderNumber();

    const order = await Order.create({
      orderNumber,
      outlet: outlet._id,
      customerName,
      customerPhone,
      customerAddress: orderType === 'Delivery' ? customerAddress : '',
      orderType,
      items: formattedItems,
      itemCount: totalItems,
      totalAmount: calculatedTotal,
      deliveryFee: appliedDeliveryFee,
      specialInstructions,
      status: initialStatus,
      channel,
    });

    // Decrement inventory stock for each ordered product
    for (const [prodId, qtyToDecrement] of requestedQtyByProduct.entries()) {
      const inv = inventoryMap.get(prodId);
      if (inv) {
        inv.stockQuantity = Math.max(0, inv.stockQuantity - qtyToDecrement);
        if (inv.stockQuantity === 0) {
          inv.isOutOfStock = true;
        }
        await inv.save();
      }
    }

    const populated = await Order.findById(order._id).populate(
      'outlet',
      'name code city phone whatsappNumber address'
    );

    const cleanCustomerDigits = buildWhatsAppDigits(customerPhone);
    const receiptText = `*🧋 DREAM BUBBLES - ORDER #${orderNumber}*\nOutlet: ${outlet.name}\nType: ${orderType}\nTotal: ₹${calculatedTotal}\nStatus: ${initialStatus}`;
    const whatsappUrl = cleanCustomerDigits
      ? `https://wa.me/${cleanCustomerDigits}?text=${encodeURIComponent(receiptText)}`
      : '';

    res.status(201).json({
      success: true,
      message: `Order #${orderNumber} logged successfully`,
      data: populated,
      whatsappUrl,
    });
  } catch (error) {
    res.status(error.statusCode || 400).json({ success: false, message: error.message });
  }
};

// PUT /api/outlet/orders/:id/status
exports.updateOutletOrderStatus = async (req, res) => {
  try {
    const outletId = getRequiredOutletId(req);
    const { status } = req.body;

    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid order ID' });
    }

    if (!VALID_ORDER_STATUSES.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Must be one of: ${VALID_ORDER_STATUSES.join(', ')}`,
      });
    }

    const order = await Order.findOne({ _id: req.params.id, outlet: outletId });
    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Order not found for this outlet.',
      });
    }

    const prevStatus = order.status;

    // Restore stock when transitioning into Cancelled; re-decrement if un-cancelled
    if (status === 'Cancelled' && prevStatus !== 'Cancelled') {
      for (const item of order.items) {
        await Inventory.findOneAndUpdate(
          { outlet: outletId, product: item.product },
          { $inc: { stockQuantity: item.quantity }, $set: { isOutOfStock: false } }
        );
      }
    } else if (prevStatus === 'Cancelled' && status !== 'Cancelled') {
      for (const item of order.items) {
        const inv = await Inventory.findOne({ outlet: outletId, product: item.product });
        if (inv) {
          inv.stockQuantity = Math.max(0, inv.stockQuantity - item.quantity);
          if (inv.stockQuantity === 0) inv.isOutOfStock = true;
          await inv.save();
        }
      }
    }

    order.status = status;
    await order.save();

    const populated = await Order.findById(order._id).populate(
      'outlet',
      'name code city phone whatsappNumber address'
    );

    res.json({
      success: true,
      message: `Order #${order.orderNumber} updated to ${status}`,
      data: populated,
    });
  } catch (error) {
    res.status(error.statusCode || 400).json({ success: false, message: error.message });
  }
};

// GET /api/outlet/inventory
exports.getOutletInventory = async (req, res) => {
  try {
    const outletId = getRequiredOutletId(req);
    const { lowStockOnly, search } = req.query;

    let records = await Inventory.find({ outlet: outletId })
      .populate('outlet', 'name code city phone whatsappNumber')
      .populate({
        path: 'product',
        populate: { path: 'category', select: 'name isActive' },
      });

    records = records.filter((r) => r.product && !r.product.deletedAt && r.outlet);

    if (lowStockOnly === 'true') {
      records = records.filter(
        (r) => r.isOutOfStock || r.stockQuantity <= r.lowStockThreshold
      );
    }

    if (search && search.trim()) {
      const s = search.trim().toLowerCase();
      records = records.filter(
        (r) =>
          r.product.name.toLowerCase().includes(s) ||
          (r.product.category?.name || '').toLowerCase().includes(s)
      );
    }

    const enriched = records
      .map((rec) => {
        const plain = rec.toObject();
        const productPlain = attachResolvedImageUrl(plain.product);
        const isOfferedAtOutlet =
          !Array.isArray(productPlain.availableOutlets) ||
          productPlain.availableOutlets.some((id) => String(id) === String(outletId));
        return {
          ...plain,
          product: productPlain,
          isOfferedAtOutlet,
        };
      })
      .sort((a, b) => (a.product?.name || '').localeCompare(b.product?.name || ''));

    res.json({ success: true, count: enriched.length, data: enriched });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

// PUT /api/outlet/inventory/:id
exports.updateOutletInventoryItem = async (req, res) => {
  try {
    const outletId = getRequiredOutletId(req);
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid inventory ID' });
    }

    const parsed = validateWithSchema(updateInventorySchema, req.body);
    if (!parsed.ok) {
      return res.status(400).json({
        success: false,
        message: parsed.message,
        errors: parsed.errors,
      });
    }

    const existing = await Inventory.findOne({ _id: req.params.id, outlet: outletId });
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Inventory item not found for this outlet.',
      });
    }

    const { stockQuantity, lowStockThreshold, isOutOfStock } = parsed.data;
    if (stockQuantity !== undefined) {
      existing.stockQuantity = stockQuantity;
      if (isOutOfStock === undefined) {
        existing.isOutOfStock = stockQuantity === 0;
      }
      existing.lastRestockedAt = Date.now();
    }
    if (lowStockThreshold !== undefined) {
      existing.lowStockThreshold = lowStockThreshold;
    }
    if (isOutOfStock !== undefined) {
      existing.isOutOfStock = isOutOfStock;
    }

    await existing.save();

    const populated = await Inventory.findById(existing._id)
      .populate('outlet', 'name code city')
      .populate({ path: 'product', populate: { path: 'category', select: 'name isActive' } });

    res.json({
      success: true,
      message: 'Inventory updated successfully',
      data: populated,
    });
  } catch (error) {
    res.status(error.statusCode || 400).json({ success: false, message: error.message });
  }
};

// POST /api/outlet/inventory/batch-update
exports.batchUpdateOutletInventory = async (req, res) => {
  try {
    const outletId = getRequiredOutletId(req);
    const parsed = validateWithSchema(batchInventorySchema, req.body);
    if (!parsed.ok) {
      return res.status(400).json({
        success: false,
        message: parsed.message,
        errors: parsed.errors,
      });
    }

    const { updates } = parsed.data;
    const ids = updates.map((u) => u.id);
    const ownedCount = await Inventory.countDocuments({
      _id: { $in: ids },
      outlet: outletId,
    });

    if (ownedCount !== new Set(ids).size) {
      return res.status(403).json({
        success: false,
        message: 'One or more inventory records do not belong to your outlet.',
      });
    }

    await Promise.all(
      updates.map((item) => {
        const setData = { lastRestockedAt: Date.now() };
        if (item.stockQuantity !== undefined) {
          setData.stockQuantity = item.stockQuantity;
          if (item.isOutOfStock === undefined) {
            setData.isOutOfStock = item.stockQuantity === 0;
          }
        }
        if (item.lowStockThreshold !== undefined) {
          setData.lowStockThreshold = item.lowStockThreshold;
        }
        if (item.isOutOfStock !== undefined) {
          setData.isOutOfStock = item.isOutOfStock;
        }
        return Inventory.findOneAndUpdate(
          { _id: item.id, outlet: outletId },
          { $set: setData },
          { new: true }
        );
      })
    );

    res.json({
      success: true,
      message: `Updated stock for ${updates.length} item(s).`,
    });
  } catch (error) {
    res.status(error.statusCode || 400).json({ success: false, message: error.message });
  }
};

// POST /api/outlet/inventory/sync
exports.syncOutletInventory = async (req, res) => {
  try {
    const outletId = getRequiredOutletId(req);
    const products = await Product.find({ deletedAt: null });
    let createdCount = 0;

    for (const product of products) {
      const exists = await Inventory.findOne({ outlet: outletId, product: product._id });
      if (!exists) {
        const offeredHere =
          !Array.isArray(product.availableOutlets) ||
          product.availableOutlets.some((id) => String(id) === String(outletId));
        await Inventory.create({
          outlet: outletId,
          product: product._id,
          stockQuantity: offeredHere && product.isAvailable ? 50 : 0,
          lowStockThreshold: 10,
          isOutOfStock: !(offeredHere && product.isAvailable),
        });
        createdCount += 1;
      }
    }

    res.json({
      success: true,
      message: `Catalog sync complete. Created ${createdCount} missing inventory record(s).`,
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

// GET /api/outlet/menu
exports.getOutletMenu = async (req, res) => {
  try {
    const outletId = getRequiredOutletId(req);
    const [categories, products, inventoryRecords] = await Promise.all([
      Category.find({ deletedAt: null }).select('-image -imageUrl -imageFileId'),
      Product.find({ deletedAt: null })
        .populate('category', 'name slug isActive sortOrder displayOrder')
        .sort({ createdAt: -1 }),
      Inventory.find({ outlet: outletId }),
    ]);

    const invMap = new Map(inventoryRecords.map((r) => [r.product.toString(), r]));

    const menuItems = products.map((prod) => {
      const plain = attachResolvedImageUrl(prod.toObject());
      const inv = invMap.get(plain._id.toString());
      const isOfferedAtOutlet =
        !Array.isArray(plain.availableOutlets) ||
        plain.availableOutlets.some((id) => String(id?._id || id) === String(outletId));
      const stockQty = inv ? inv.stockQuantity : isOfferedAtOutlet ? 50 : 0;
      const isOut = inv ? inv.isOutOfStock || inv.stockQuantity <= 0 : !isOfferedAtOutlet;

      return {
        ...plain,
        isOfferedAtOutlet,
        outletStock: {
          inventoryId: inv?._id || null,
          stockQuantity: stockQty,
          lowStockThreshold: inv?.lowStockThreshold ?? 10,
          isOutOfStock: isOut,
        },
        effectiveAvailable:
          Boolean(plain.isAvailable) &&
          plain.category?.isActive !== false &&
          isOfferedAtOutlet &&
          !isOut,
      };
    });

    const sortedCategories = categories
      .map((c) => c.toObject())
      .sort((a, b) => (a.sortOrder ?? a.displayOrder ?? 0) - (b.sortOrder ?? b.displayOrder ?? 0));

    res.json({
      success: true,
      count: menuItems.length,
      data: menuItems,
      categories: sortedCategories,
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

// PUT /api/outlet/menu/:productId/availability
exports.toggleOutletMenuAvailability = async (req, res) => {
  try {
    const outletId = getRequiredOutletId(req);
    const { productId } = req.params;
    const { available } = req.body;

    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(400).json({ success: false, message: 'Invalid product ID' });
    }
    if (typeof available !== 'boolean') {
      return res.status(400).json({
        success: false,
        message: 'available must be a boolean',
      });
    }

    const product = await Product.findOne({ _id: productId, deletedAt: null }).populate(
      'category',
      'name slug isActive'
    );
    if (!product) {
      return res.status(404).json({ success: false, message: 'Menu item not found' });
    }

    // Preserve all other outlets when product previously defaulted to undefined (all outlets)
    let nextOutlets;
    if (Array.isArray(product.availableOutlets)) {
      nextOutlets = product.availableOutlets.map((id) => String(id));
    } else {
      const allOutlets = await Outlet.find({}).select('_id');
      nextOutlets = allOutlets.map((o) => o._id.toString());
    }

    const hasThisOutlet = nextOutlets.includes(String(outletId));
    if (available && !hasThisOutlet) {
      nextOutlets.push(String(outletId));
    } else if (!available && hasThisOutlet) {
      nextOutlets = nextOutlets.filter((id) => id !== String(outletId));
    }

    product.availableOutlets = nextOutlets;
    await product.save();

    let inv = await Inventory.findOne({ outlet: outletId, product: product._id });
    if (!inv) {
      inv = await Inventory.create({
        outlet: outletId,
        product: product._id,
        stockQuantity: available ? 50 : 0,
        lowStockThreshold: 10,
        isOutOfStock: !available,
      });
    } else {
      inv.isOutOfStock = !available;
      if (available && inv.stockQuantity <= 0) {
        inv.stockQuantity = 50;
      }
      inv.lastRestockedAt = Date.now();
      await inv.save();
    }

    res.json({
      success: true,
      message: `"${product.name}" is now ${available ? 'available' : 'unavailable'} at this branch.`,
      data: {
        ...attachResolvedImageUrl(product.toObject()),
        isOfferedAtOutlet: available,
        outletStock: {
          inventoryId: inv._id,
          stockQuantity: inv.stockQuantity,
          lowStockThreshold: inv.lowStockThreshold,
          isOutOfStock: inv.isOutOfStock,
        },
        effectiveAvailable:
          Boolean(product.isAvailable) &&
          product.category?.isActive !== false &&
          available &&
          !inv.isOutOfStock &&
          inv.stockQuantity > 0,
      },
    });
  } catch (error) {
    res.status(error.statusCode || 400).json({ success: false, message: error.message });
  }
};

// GET /api/outlet/profile
exports.getOutletProfile = async (req, res) => {
  try {
    const outletId = getRequiredOutletId(req);
    const outlet = await Outlet.findById(outletId);
    if (!outlet) {
      return res.status(404).json({ success: false, message: 'Outlet not found' });
    }
    res.json({ success: true, data: normalizeOutletDoc(outlet) });
  } catch (error) {
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

// PUT /api/outlet/profile
exports.updateOutletProfile = async (req, res) => {
  try {
    const outletId = getRequiredOutletId(req);
    const existing = await Outlet.findById(outletId);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Outlet not found' });
    }

    const parsed = validateWithSchema(updateOutletProfileSchema, req.body);
    if (!parsed.ok) {
      return res.status(400).json({
        success: false,
        message: parsed.message,
        errors: parsed.errors,
      });
    }

    const { isActive, openingHours, phone, whatsappNumber, tags } = parsed.data;
    const updatePayload = {};

    if (isActive !== undefined) updatePayload.isActive = isActive;
    if (openingHours !== undefined) updatePayload.openingHours = openingHours;
    if (phone !== undefined) updatePayload.phone = phone;
    if (whatsappNumber !== undefined) {
      updatePayload.whatsappNumber = normalizeIndianWhatsApp(whatsappNumber);
    }
    if (tags !== undefined) {
      updatePayload.tags = Array.isArray(tags)
        ? tags
        : String(tags)
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean);
    }

    const updated = await Outlet.findByIdAndUpdate(outletId, updatePayload, {
      new: true,
      runValidators: true,
    });

    res.json({
      success: true,
      message: 'Branch profile updated successfully',
      data: normalizeOutletDoc(updated),
    });
  } catch (error) {
    res.status(error.statusCode || 400).json({ success: false, message: error.message });
  }
};
