const express = require('express');
const router = express.Router();
const {
  requireAuth,
  requireAdmin,
  requireOutletOrAdmin,
} = require('../middleware/authMiddleware');
const {
  getOrders,
  getOrderById,
  createOrder,
  updateOrderStatus,
  deleteOrder,
} = require('../controllers/orderController');

router.route('/').get(requireAuth, requireOutletOrAdmin, getOrders).post(createOrder);
router
  .route('/:id')
  .get(requireAuth, requireOutletOrAdmin, getOrderById)
  .delete(requireAuth, requireAdmin, deleteOrder);
router.put('/:id/status', requireAuth, requireOutletOrAdmin, updateOrderStatus);

module.exports = router;
