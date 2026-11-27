const express = require('express');
const router = express.Router();
const { requireAuth, requireOutletOrAdmin } = require('../middleware/authMiddleware');
const {
  getOutletDashboard,
  getOutletOrders,
  createOutletOrder,
  updateOutletOrderStatus,
  getOutletInventory,
  updateOutletInventoryItem,
  batchUpdateOutletInventory,
  syncOutletInventory,
  getOutletMenu,
  toggleOutletMenuAvailability,
  getOutletProfile,
  updateOutletProfile,
} = require('../controllers/outletPortalController');

router.use(requireAuth, requireOutletOrAdmin);

router.get('/dashboard', getOutletDashboard);

router.get('/orders', getOutletOrders);
router.post('/orders', createOutletOrder);
router.put('/orders/:id/status', updateOutletOrderStatus);

router.get('/inventory', getOutletInventory);
router.post('/inventory/batch-update', batchUpdateOutletInventory);
router.post('/inventory/sync', syncOutletInventory);
router.put('/inventory/:id', updateOutletInventoryItem);

router.get('/menu', getOutletMenu);
router.put('/menu/:productId/availability', toggleOutletMenuAvailability);

router.get('/profile', getOutletProfile);
router.put('/profile', updateOutletProfile);

module.exports = router;
