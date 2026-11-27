const express = require('express');
const router = express.Router();
const { requireAuth, requireAdmin } = require('../middleware/authMiddleware');
const {
  getOutletUsers,
  createOutletUser,
  updateOutletUser,
  deleteOutletUser,
} = require('../controllers/adminOutletUserController');

router.use(requireAuth, requireAdmin);

router.get('/', getOutletUsers);
router.post('/', createOutletUser);
router.put('/:id', updateOutletUser);
router.delete('/:id', deleteOutletUser);

module.exports = router;
