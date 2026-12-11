const express = require('express');
const router = express.Router();
const controller = require('../controllers/orderControllers.js');
const { verifyJWT, requireFinance, requireRoles } = require('../lib/middleware.js');
const uploadPO = require('../lib/poUpload.js');
const salesRoles = requireRoles('staff', 'admin');

router.post(
	'/create',
	verifyJWT,
	salesRoles,
	uploadPO.single('purchaseOrder'),
	controller.createOrderFromConfirmedQuote
);
router.put('/:orderId/resubmit', verifyJWT, salesRoles, uploadPO.single('purchaseOrder'), controller.createOrderFromConfirmedQuote);
router.get('/my', verifyJWT, controller.getMyOrders);

router.get('/all', verifyJWT, requireRoles('admin', 'finance', 'operations'), controller.getAllOrders);

router.delete('/:orderId/delete', verifyJWT, controller.deleteOrder);

router.patch('/:orderId/finance-pricing', verifyJWT, requireFinance, controller.updateFinancePricing);

router.patch(
	'/:orderId/approval',
	verifyJWT,
	requireFinance,
	controller.soApproval
);

module.exports = router;
