const Inventory = require('../models/Inventory');
const Outlet = require('../models/Outlet');
const Product = require('../models/Product');
const { resolveScopedOutletId } = require('../middleware/authMiddleware');

// GET /api/inventory
// Query params: outletId, lowStockOnly
exports.getInventory = async (req, res) => {
  try {
    const { outletId, lowStockOnly, search } = req.query;
    let query = {};

    const scopedOutletId = resolveScopedOutletId(req, outletId);
    if (scopedOutletId) {
      query.outlet = scopedOutletId;
    }

    let records = await Inventory.find(query)
      .populate('outlet', 'name city phone whatsappNumber')
      .populate({
        path: 'product',
        populate: { path: 'category', select: 'name' },
      });

    // Filter out null or soft-deleted products/outlets
    records = records.filter(
      (r) => r.product && !r.product.deletedAt && r.outlet && !r.outlet.deletedAt
    );

    if (lowStockOnly === 'true') {
      records = records.filter(
        (r) => r.isOutOfStock || r.stockQuantity <= r.lowStockThreshold
      );
    }

    if (search) {
      const s = search.toLowerCase();
      records = records.filter(
        (r) =>
          r.product.name.toLowerCase().includes(s) ||
          r.outlet.name.toLowerCase().includes(s)
      );
    }

    res.json({
      success: true,
      count: records.length,
      data: records,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// PUT /api/inventory/:id
exports.updateInventoryItem = async (req, res) => {
  try {
    const { stockQuantity, lowStockThreshold, isOutOfStock } = req.body;
    const updateData = {};

    if (stockQuantity !== undefined) {
      updateData.stockQuantity = Math.max(0, parseInt(stockQuantity, 10));
      updateData.isOutOfStock = updateData.stockQuantity === 0;
    }
    if (lowStockThreshold !== undefined) {
      updateData.lowStockThreshold = Math.max(0, parseInt(lowStockThreshold, 10));
    }
    if (isOutOfStock !== undefined) {
      updateData.isOutOfStock = isOutOfStock;
    }
    updateData.lastRestockedAt = Date.now();

    const existing = await Inventory.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Inventory item not found' });
    }
    if (req.user?.role === 'outlet') {
      resolveScopedOutletId(req, existing.outlet);
    }

    const record = await Inventory.findByIdAndUpdate(req.params.id, updateData, {
      new: true,
    })
      .populate('outlet', 'name city')
      .populate('product', 'name price');

    res.json({ success: true, message: 'Inventory updated successfully', data: record });
  } catch (error) {
    res.status(error.statusCode || 400).json({ success: false, message: error.message });
  }
};

// POST /api/inventory/batch-update
// Accepts: { updates: [ { id, stockQuantity, isOutOfStock }, ... ] }
exports.batchUpdateInventory = async (req, res) => {
  try {
    const { updates } = req.body;
    if (!Array.isArray(updates) || updates.length === 0) {
      return res.status(400).json({ success: false, message: 'Invalid updates array' });
    }

    const scopedOutletId =
      req.user?.role === 'outlet' ? resolveScopedOutletId(req) : null;

    if (scopedOutletId) {
      const ids = updates.map((u) => u.id);
      const ownedCount = await Inventory.countDocuments({
        _id: { $in: ids },
        outlet: scopedOutletId,
      });
      if (ownedCount !== new Set(ids).size) {
        return res.status(403).json({
          success: false,
          message: 'Forbidden: One or more inventory items belong to another outlet.',
        });
      }
    }

    const promises = updates.map((item) => {
      const data = {};
      if (item.stockQuantity !== undefined) {
        data.stockQuantity = Math.max(0, item.stockQuantity);
        data.isOutOfStock = data.stockQuantity === 0;
      }
      if (item.isOutOfStock !== undefined) {
        data.isOutOfStock = item.isOutOfStock;
      }
      const filter = scopedOutletId
        ? { _id: item.id, outlet: scopedOutletId }
        : { _id: item.id };
      return Inventory.findOneAndUpdate(filter, data, { new: true });
    });

    await Promise.all(promises);
    res.json({ success: true, message: `Successfully updated ${updates.length} items` });
  } catch (error) {
    res.status(error.statusCode || 400).json({ success: false, message: error.message });
  }
};

// POST /api/inventory/sync
// Ensures every active product has an inventory record for every active outlet (or scoped outlet)
exports.syncInventory = async (req, res) => {
  try {
    const scopedOutletId =
      req.user?.role === 'outlet' ? resolveScopedOutletId(req) : null;
    const outlets = scopedOutletId
      ? await Outlet.find({ _id: scopedOutletId })
      : await Outlet.find({ isActive: true });
    const products = await Product.find({ isAvailable: true, deletedAt: null });
    let createdCount = 0;

    for (const outlet of outlets) {
      for (const product of products) {
        const exists = await Inventory.findOne({ outlet: outlet._id, product: product._id });
        if (!exists) {
          await Inventory.create({
            outlet: outlet._id,
            product: product._id,
            stockQuantity: 50,
            lowStockThreshold: 10,
            isOutOfStock: false,
          });
          createdCount++;
        }
      }
    }

    res.json({
      success: true,
      message: `Inventory sync complete. Created ${createdCount} missing records.`,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
