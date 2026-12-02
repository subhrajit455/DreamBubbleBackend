const Order = require('../models/Order');
const Outlet = require('../models/Outlet');
const Product = require('../models/Product');
const Inventory = require('../models/Inventory');

// GET /api/analytics/dashboard
exports.getDashboardStats = async (req, res) => {
  try {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const [
      totalOutlets,
      activeOutlets,
      totalProducts,
      totalOrders,
      revenueResult,
      todayStats,
      statusCounts,
      channelCounts,
      lowStockCount,
      outOfStockCount,
      recentOrders,
      outletSales,
      topProducts,
    ] = await Promise.all([
      Outlet.countDocuments(),
      Outlet.countDocuments({ isActive: true }),
      Product.countDocuments({ deletedAt: null }),
      Order.countDocuments(),
      Order.aggregate([
        { $match: { status: { $ne: 'Cancelled' } } },
        { $group: { _id: null, totalRevenue: { $sum: '$totalAmount' } } },
      ]),
      Order.aggregate([
        {
          $match: {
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
      Order.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
      Order.aggregate([
        { $match: { status: { $ne: 'Cancelled' } } },
        { $group: { _id: '$channel', count: { $sum: 1 }, revenue: { $sum: '$totalAmount' } } },
      ]),
      Inventory.countDocuments({
        $expr: { $lte: ['$stockQuantity', '$lowStockThreshold'] },
      }),
      Inventory.countDocuments({
        $or: [{ isOutOfStock: true }, { stockQuantity: { $lte: 0 } }],
      }),
      Order.find()
        .populate('outlet', 'name city')
        .sort({ createdAt: -1 })
        .limit(8),
      Order.aggregate([
        { $match: { status: { $ne: 'Cancelled' } } },
        {
          $group: {
            _id: '$outlet',
            revenue: { $sum: '$totalAmount' },
            orderCount: { $sum: 1 },
          },
        },
        {
          $lookup: {
            from: 'outlets',
            localField: '_id',
            foreignField: '_id',
            as: 'outletInfo',
          },
        },
        { $unwind: '$outletInfo' },
        {
          $project: {
            outletName: '$outletInfo.name',
            city: '$outletInfo.city',
            revenue: 1,
            orderCount: 1,
          },
        },
        { $sort: { revenue: -1 } },
      ]),
      Order.aggregate([
        {
          $match: {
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

    const totalRevenue = revenueResult.length > 0 ? revenueResult[0].totalRevenue : 0;
    const todayRevenue = todayStats[0]?.todayRevenue || 0;
    const todayOrders = todayStats[0]?.todayOrders || 0;

    const statusMap = {
      Pending: 0,
      Confirmed: 0,
      Preparing: 0,
      Delivered: 0,
      Cancelled: 0,
    };
    statusCounts.forEach((s) => {
      if (statusMap[s._id] !== undefined) {
        statusMap[s._id] = s.count;
      }
    });

    const channelBreakdown = {
      WhatsApp: { count: 0, revenue: 0 },
      Call: { count: 0, revenue: 0 },
      Online: { count: 0, revenue: 0 },
    };
    channelCounts.forEach((c) => {
      if (c._id && channelBreakdown[c._id]) {
        channelBreakdown[c._id] = { count: c.count, revenue: c.revenue };
      }
    });

    const activeOrders =
      statusMap.Pending +
      statusMap.Confirmed +
      statusMap.Preparing;

    res.json({
      success: true,
      data: {
        totalRevenue,
        todayRevenue,
        todayOrders,
        totalOrders,
        activeOrders,
        activeOutlets,
        totalOutlets,
        totalProducts,
        lowStockCount,
        outOfStockCount,
        pendingOrders: statusMap.Pending,
        statusBreakdown: statusMap,
        channelBreakdown,
        recentOrders,
        outletSales,
        topProducts,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
