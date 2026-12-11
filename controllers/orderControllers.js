const convertCurrency = require('../lib/convertCurrency.js');
const Order = require('../models/Order');
const Quote = require('../models/Quotes');
const getNextSequence = require('../lib/getNextSequence.js');
const User = require('../models/Users');
const Deals = require('../models/Deals');
const uploadedFile = require('../lib/uploadedFile');
const { calculateProduct, quoteTotals, round } = require('../lib/quotePricing');
const { isValidObjectId } = require('mongoose');
const { notifySellOrderCreated, notifySellOrderDecision } = require('../lib/notifications');

let fulfillmentSynced = false;
const syncApprovedFulfillment = async () => {
	if (fulfillmentSynced) return;
	await Order.updateMany(
		{
			isSOApproved: true,
			status: 'Accepted',
			$or: [
				{ fulfillmentStatus: { $exists: false } },
				{ fulfillmentStatus: 'awaiting_approval' },
			],
		},
		{ $set: { fulfillmentStatus: 'ready_for_operations' } }
	);
	fulfillmentSynced = true;
};

const parseOrderList = (value) => typeof value === 'string' ? JSON.parse(value) : value;
const validTaxes = (taxes) => Array.isArray(taxes) && taxes.every((tax) =>
	tax && typeof tax.tax === 'string' && tax.tax.trim() &&
	(typeof tax.percent === 'number' || (typeof tax.percent === 'string' && tax.percent.trim())) &&
	Number.isFinite(Number(tax.percent)) && Number(tax.percent) >= 0
);

const taxTerms = (taxes = []) => taxes.map(({ tax, percent }) =>
	JSON.stringify([String(tax || '').trim().toLowerCase(), Number(percent) || 0])
).sort();

const productTerms = (products = [], includePricing = true) => products.map((product) => JSON.stringify([
	String(product.productName || '').trim(),
	String(product.description || '').trim(),
	Number(product.quantity),
	...(includePricing ? [round(product.listPrice), taxTerms(product.Tax)] : []),
])).sort();

const quoteDifferences = (order, quote) => {
	const differences = [];
	if (order.currency !== (quote.currency || 'PKR')) differences.push('Currency differs from the confirmed quote');
	if (order.financePricingEditedBy) {
		if (JSON.stringify(productTerms(order.products, false)) !== JSON.stringify(productTerms(quote.products, false))) {
			differences.push('Products or quantities differ from the confirmed quote');
		}
		return differences;
	}
	if (JSON.stringify(productTerms(order.products)) !== JSON.stringify(productTerms(quote.products))) {
		differences.push('Products, quantities, unit prices or line taxes differ from the confirmed quote');
	}
	if (JSON.stringify(taxTerms(order.otherTax)) !== JSON.stringify(taxTerms(quote.otherTax))) {
		differences.push('Order taxes differ from the confirmed quote');
	}
	const quoteTotal = quoteTotals(quote.products.map(({ quantity, listPrice, Tax }) =>
		calculateProduct({ quantity, listPrice, Tax })
	), quote.otherTax).grandTotal;
	if (round(order.grandTotal) !== quoteTotal) differences.push('Order total differs from the confirmed quote');
	return differences;
};

const createOrderFromConfirmedQuote = async (req, res) => {
	try {
		const { quoteId, products, otherTax = [] } = req.body;
		const { orderId } = req.params;
		if (!isValidObjectId(quoteId) || (orderId && !isValidObjectId(orderId))) {
			return res.status(400).json({ message: 'A valid confirmed quotation and order reference are required' });
		}

		let orderProducts, orderTaxes;
		try {
			orderProducts = parseOrderList(products);
			orderTaxes = parseOrderList(otherTax);
		} catch {
			return res.status(400).json({ message: 'Products and taxes must be valid lists' });
		}
		if (!Array.isArray(orderProducts) || !orderProducts.length || !validTaxes(orderTaxes) ||
			orderProducts.some((item) => !item || typeof item.productName !== 'string' || !item.productName.trim() ||
				!Number.isFinite(Number(item.quantity)) || Number(item.quantity) < 1 ||
				item.listPrice === '' || item.listPrice == null || !Number.isFinite(Number(item.listPrice)) ||
				Number(item.listPrice) < 0 || !validTaxes(item.Tax ?? item.tax ?? []))) {
			return res.status(400).json({ message: 'Enter valid product names, quantities, unit prices and taxes' });
		}

		const quote = await Quote.findById(quoteId);
		if (!quote || !quote.isActive || quote.archivedAt ||
			(req.user.role !== 'admin' && String(quote.quoteOwner) !== String(req.user.id))) {
			return res.status(404).json({ message: 'Quote not found' });
		}
		if (quote.quoteStage !== 'Confirmed') {
			return res.status(409).json({ message: 'Select a confirmed quote' });
		}

		const preparedProducts = orderProducts.map((item) => {
			const { quantity, listPrice, Tax, amount, taxAmount, total } = calculateProduct({
				quantity: item.quantity,
				listPrice: item.listPrice,
				Tax: item.Tax ?? item.tax,
			});
			return { productName: item.productName, description: item.description || '', quantity, listPrice, Tax, amount, taxAmount, total };
		});
		const totals = quoteTotals(preparedProducts, orderTaxes);
		const fields = {
			finalQuote: quote._id,
			products: preparedProducts,
			otherTax: totals.otherTax,
			otherTaxAmount: totals.otherTaxAmount,
			subtotal: totals.subTotal,
			grandTotal: totals.grandTotal,
			currency: quote.currency || 'PKR',
			confirmedDate: new Date(),
			status: 'Pending',
			isSOApproved: false,
			fulfillmentStatus: 'awaiting_approval',
			...(req.file ? { purchaseOrder: uploadedFile(req.file) } : {}),
		};

		let order;
		if (orderId) {
			order = await Order.findOneAndUpdate(
				{ _id: orderId, isActive: true, status: 'Returned', createdBy: req.user.id },
				{ $set: fields, $unset: { reviewReason: '', decidedBy: '', decidedAt: '', financePricingEditedBy: '', financePricingEditedAt: '' } },
				{ new: true, runValidators: true }
			);
			if (!order) return res.status(409).json({ message: 'Only your returned orders can be resubmitted' });
		} else {
			const seq = await getNextSequence('order');
			order = await Order.create({
				...fields,
				orderNumber: `TIPL-${String(seq).padStart(5, '0')}`,
				createdBy: req.user.id,
			});
		}
		await notifySellOrderCreated(order, quote, req.user);
		return res.status(orderId ? 200 : 201).json({
			success: true,
			message: orderId ? 'Sales order resubmitted for review' : 'Sales order created',
			data: order,
		});
	} catch (error) {
		console.error('Save sales order:', error);
		return res.status(500).json({ message: 'Failed to save sales order' });
	}
};

const deleteOrder = async (req, res) => {
	try {
		const owner = req.user.role === 'admin' ? {} : { createdBy: req.user.id };
		const updated = await Order.updateOne(
			{ _id: req.params.orderId, isActive: true, status: 'Pending', ...owner },
			{ $set: { isActive: false } }
		);
		if (!updated.modifiedCount) return res.status(404).json({ message: 'Pending order not found' });
		return res.json({ success: true, message: 'Order deleted successfully' });
	} catch (error) {
		console.error('Delete Order Error:', error);
		return res.status(500).json({ message: 'Failed to delete order' });
	}
};

const getMyOrders = async (req, res) => {
	try {
		const { page = 1, limit = 10, search = '', isSOApproved } = req.query;

		/*
		==============================
		SAFE PAGINATION
		==============================
		*/

		const safePage = Math.max(1, Number(page));
		const safeLimit = Math.min(50, Math.max(1, Number(limit)));

		const skip = (safePage - 1) * safeLimit;

		/*
		==============================
		FILTER
		==============================
		*/

		const filter = {
			createdBy: req.user.id,
			isActive: true,
		};

		if (typeof isSOApproved !== 'undefined') {
			if (isSOApproved === 'true') Object.assign(filter, { isSOApproved: true, status: 'Accepted' });
			else filter.status = { $ne: 'Accepted' };
		}

		/*
		==============================
		SEARCH
		==============================
		*/

		if (search) {
			filter.$or = [
				{
					orderNumber: {
						$regex: search,
						$options: 'i',
					},
				},
			];
		}

		/*
		==============================
		QUERY
		==============================
		*/

		const [orders, total] = await Promise.all([
			Order.find(filter)
				.populate({
					path: 'finalQuote',
					select: 'subject quoteNumber quoteStage currency finalTotal',
					populate: [
						{
							path: 'deal',
							select: 'dealName stage',
						},
						{
							path: 'account',
							select: 'accountName',
						},
						{
							path: 'contact',
							select: 'firstName lastName',
						},
					],
				})
				.select('-financePricingHistory')
				.sort({
					createdAt: -1,
				})
				.skip(skip)
				.limit(safeLimit)
				.lean(),

			Order.countDocuments(filter),
		]);

		/*
		==============================
		RESPONSE
		==============================
		*/

		return res.json({
			success: true,

			data: orders,

			pagination: {
				total,
				page: safePage,
				limit: safeLimit,
				pages: Math.ceil(total / safeLimit),
			},
		});
	} catch (error) {
		console.error('Get Order Error:', error);

		return res.status(500).json({
			success: false,
			message: 'Failed to fetch orders',
		});
	}
};

// ----------------------------------------------------------------------------------

const getAllOrders = async (req, res) => {
	try {
		await syncApprovedFulfillment();
		const {
			page = 1,
			limit = 10,
			search = '',
			isSOApproved,
			fulfillmentStatus,
		} = req.query;

		/*
		==============================
		SAFE PAGINATION
		==============================
		*/

		const safePage = Math.max(1, Number(page));
		const safeLimit = Math.min(200, Math.max(1, Number(limit)));

		const skip = (safePage - 1) * safeLimit;

		/*
		==============================
		FILTER
		==============================
		*/

		const filter = {
			isActive: true,
		};

		if (typeof isSOApproved !== 'undefined') {
			if (isSOApproved === 'true') Object.assign(filter, { isSOApproved: true, status: 'Accepted' });
			else filter.status = { $ne: 'Accepted' };
		}

		if (fulfillmentStatus) {
			const statuses = String(fulfillmentStatus)
				.split(',')
				.map((s) => s.trim())
				.filter(Boolean);
			if (statuses.length === 1) {
				filter.fulfillmentStatus = statuses[0];
			} else if (statuses.length > 1) {
				filter.fulfillmentStatus = { $in: statuses };
			}
		}

		/*
		==============================
		SEARCH
		==============================
		*/

		if (search) {
			filter.$or = [
				{
					orderNumber: {
						$regex: search,
						$options: 'i',
					},
				},
			];
		}

		/*
		==============================
		QUERY
		==============================
		*/

		const [orders, total] = await Promise.all([
			Order.find(filter)
				.populate({
					path: 'finalQuote',
					select: 'subject quoteStage currency finalTotal',
					populate: [
						{
							path: 'deal',
							select: 'dealName stage',
						},
						{
							path: 'account',
							select: 'accountName',
						},
						{
							path: 'contact',
							select: 'firstName lastName',
						},
					],
				})
				.populate('createdBy', 'name email')
				.populate('financePricingEditedBy', 'name')
				.select('-financePricingHistory')
				.sort({
					createdAt: -1,
				})
				.skip(skip)
				.limit(safeLimit)
				.lean(),

			Order.countDocuments(filter),
		]);

		/*
		==============================
		RESPONSE
		==============================
		*/

		return res.json({
			success: true,

			data: orders,

			pagination: {
				total,
				page: safePage,
				limit: safeLimit,
				pages: Math.ceil(total / safeLimit),
			},
		});
	} catch (error) {
		console.error('Get Order Error:', error);

		return res.status(500).json({
			success: false,
			message: 'Failed to fetch orders',
		});
	}
};

const updateFinancePricing = async (req, res) => {
	try {
		const { orderId } = req.params;
		const { products, otherTax, updatedAt } = req.body;
		const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
		const validPrice = (price) => (typeof price === 'number' || (typeof price === 'string' && price.trim())) &&
			Number.isFinite(Number(price)) && Number(price) >= 0;
		if (!isValidObjectId(orderId) || !reason || reason.length > 1000 || !Array.isArray(products) ||
			!products.length || products.some((line) => !line || !validPrice(line.listPrice) || !validTaxes(line.Tax)) ||
			!validTaxes(otherTax)) {
			return res.status(400).json({ msg: 'Enter valid prices and taxes and a correction reason up to 1000 characters' });
		}

		const order = await Order.findOne({ _id: orderId, isActive: true });
		if (!order) return res.status(404).json({ msg: 'Order not found' });
		if (order.status !== 'Pending' || order.isSOApproved) {
			return res.status(409).json({ msg: 'Only orders awaiting approval can be edited' });
		}
		if (String(order.createdBy) === String(req.user.id)) {
			return res.status(403).json({ msg: 'An independent reviewer must edit this order' });
		}
		if ((order.updatedAt?.toISOString() || null) !== updatedAt || products.length !== order.products.length) {
			return res.status(409).json({ msg: 'Order changed. Refresh the order before editing.' });
		}

		const corrected = order.products.map((line, index) => {
			const { listPrice, Tax } = products[index];
			const calculated = calculateProduct({ quantity: line.quantity, listPrice, Tax });
			return {
				productName: line.productName, description: line.description, quantity: line.quantity,
				listPrice: calculated.listPrice, Tax: calculated.Tax, amount: calculated.amount,
				taxAmount: calculated.taxAmount, total: calculated.total,
			};
		});
		const totals = quoteTotals(corrected, otherTax);
		if (!Number.isFinite(totals.grandTotal)) return res.status(400).json({ msg: 'The corrected total is out of range' });
		const fields = {
			products: corrected, otherTax: totals.otherTax, otherTaxAmount: totals.otherTaxAmount,
			subtotal: totals.subTotal, grandTotal: totals.grandTotal,
		};
		const amounts = (lines, taxes, grandTotal) => ({
			products: lines.map(({ productName, quantity, listPrice, Tax }) => ({
				productName, quantity, listPrice, Tax: (Tax || []).map(({ tax, percent }) => ({ tax, percent })),
			})),
			otherTax: taxes.map(({ tax, percent }) => ({ tax, percent })),
			grandTotal,
		});
		const before = amounts(order.products, order.otherTax, order.grandTotal);
		const after = amounts(corrected, totals.otherTax, totals.grandTotal);
		if (JSON.stringify(before) === JSON.stringify(after)) {
			return res.status(400).json({ msg: 'Change a price or tax before saving' });
		}
		const date = new Date();
		const updated = await Order.findOneAndUpdate(
			{ _id: orderId, isActive: true, status: 'Pending', updatedAt: order.updatedAt ?? null },
			{
				$set: { ...fields, financePricingEditedBy: req.user.id, financePricingEditedAt: date },
				$push: { financePricingHistory: { editor: req.user.id, date, reason, before, after } },
			},
			{ new: true, runValidators: true }
		).select('-financePricingHistory').populate('financePricingEditedBy', 'name');
		if (!updated) return res.status(409).json({ msg: 'Order changed. Refresh the order before editing.' });
		return res.json({ success: true, data: updated });
	} catch (error) {
		console.error('Finance pricing update error:', error);
		return res.status(500).json({ msg: 'Could not save the pricing correction' });
	}
};

const soApproval = async (req, res) => {
	try {
		const { orderId } = req.params;
		const { status, purchaseOrderReviewed } = req.body;
		const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
		if (!['Accepted', 'Rejected', 'Returned'].includes(status) || !isValidObjectId(orderId)) {
			return res.status(400).json({ msg: 'A valid order and review decision are required' });
		}
		if ((status !== 'Accepted' && !reason) || reason.length > 1000) {
			return res.status(400).json({ msg: 'Enter a review reason of at most 1000 characters' });
		}

		const decision = await Order.db.transaction(async (session) => {
			const order = await Order.findOne({ _id: orderId, isActive: true }).session(session).populate('finalQuote');
			if (!order) return { http: 404, msg: 'Order not found' };
			if (order.status !== 'Pending') return { http: 409, msg: 'Order has already been reviewed' };
			if (req.body.updatedAt !== undefined && (order.updatedAt?.toISOString() || null) !== req.body.updatedAt) {
				return { http: 409, msg: 'Order changed. Refresh the order before reviewing.' };
			}
			if (String(order.createdBy) === String(req.user.id)) {
				return { http: 403, msg: 'An independent reviewer must decide this order' };
			}
			if (status === 'Accepted') {
				if (!order.finalQuote?.isActive || order.finalQuote.archivedAt || order.finalQuote.quoteStage !== 'Confirmed') {
					return { http: 409, msg: 'Approval requires an active confirmed quote' };
				}
				const differences = quoteDifferences(order, order.finalQuote);
				if (differences.length) return { http: 409, msg: 'Return this order to Sales to correct the quote differences', differences };
				if (order.purchaseOrder?.url && purchaseOrderReviewed !== true) {
					return { http: 400, msg: 'Confirm that you checked the attached customer PO against the order' };
				}
			}

			const date = new Date();
			const accepted = status === 'Accepted';
			const updated = await Order.findOneAndUpdate(
				{ _id: order._id, isActive: true, status: 'Pending' },
				{
					$set: {
						status,
						isSOApproved: accepted,
						decidedBy: req.user.id,
						decidedAt: date,
						reviewReason: reason,
						fulfillmentStatus: accepted ? 'ready_for_operations' : 'awaiting_approval',
					},
					$push: { reviewHistory: {
						status, reviewer: req.user.id, date, reason,
						purchaseOrderReviewed: accepted && Boolean(order.purchaseOrder?.url),
					} },
				},
				{ session, new: true, runValidators: true }
			);
			if (!updated) return { http: 409, msg: 'Order has already been reviewed' };
			if (order.finalQuote?.deal && status !== 'Returned') {
				const fields = accepted
					? { amount: order.grandTotal, currency: order.currency, probability: 100, closingDate: date, stage: 'Closed Won' }
					: { stage: 'Closed Lost' };
				const dealFilter = { _id: order.finalQuote.deal };
				if (!accepted) dealFilter.stage = { $ne: 'Closed Won' };
				await Deals.updateOne(dealFilter, { $set: fields }, { session });
			}
			const owner = await User.findById(order.createdBy).session(session);
			if (owner && accepted) {
				const subtotal = order.subtotal || 0;
				const amount = order.currency === 'USD' ? await convertCurrency(subtotal, 'USD', 'PKR') : subtotal;
				if (!Number.isFinite(amount)) throw new Error('Could not determine the sales credit in PKR');
				await User.updateOne({ _id: owner._id }, { $inc: { totalSell: amount } }, { session });
			}
			return { order: updated, owner };
		});

		if (decision.http) return res.status(decision.http).json({ msg: decision.msg, differences: decision.differences });
		await notifySellOrderDecision(decision.order, decision.owner, status);
		return res.json({ success: true, message: `Order ${status}`, data: decision.order });
	} catch (error) {
		console.error('SO Approval Error:', error);
		return res.status(500).json({ msg: 'Could not complete the sales order review' });
	}
};

module.exports = {
	createOrderFromConfirmedQuote,
	getMyOrders,
	deleteOrder,
	getAllOrders,
	updateFinancePricing,
	soApproval,
};
