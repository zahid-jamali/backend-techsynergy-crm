const mongoose = require('mongoose');
const { Schema } = mongoose;

const ProductSchema = new Schema(
	{
		productName: {
			type: String,
			required: true,
			trim: true,
		},

		description: {
			type: String,
		},

		quantity: {
			type: Number,
			min: 1,
			default: 1,
		},

		listPrice: {
			type: Number,
			min: 0,
			required: true,
		},

		amount: {
			type: Number,
			default: 0, // calculated in controller
		},
		Tax:[{
			tax:String,
			percent:Number
		}],
		taxAmount:Number,

		total: {
			type: Number,
			default: 0,
		},
	},
	{ _id: false }
);

const OrderSchema = new Schema(
	{
		orderNumber: {
			type: String,
			unique: true,
			index: true,
		},

		finalQuote: {
			type: Schema.Types.ObjectId,
			ref: 'Quote',
			required: true,
			index: true,
		},

		products: {
			type: [ProductSchema],
			default: [],
		},

		purchaseOrder: {
			public_id: String,
			url: String,
		},

		confirmedDate: {
			type: Date,
		},

		invoiceTermsAndConditions:[{
			type:String,
		}],

		otherTax: [
		  {
		    tax: {
		      type: String,
		      required: true,
		      trim: true,
		    },
		    percent: {
		      type: Number,
		      min: 0,
		      default: 0,
		    },
		  },
		],

		otherTaxAmount: {
		  type: Number,
		  default: 0,
		},

		status: {
			type: String,
			enum: ['Accepted', 'Rejected', 'Pending', 'Returned'],
			default: 'Pending',
		},
		currency: {
			type: String,
			enum: ['USD', 'PKR'],
			default: 'PKR',
		},

		decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
		decidedAt: Date,
		deliveryVersion: { type: Number, default: 0 },
		reviewReason: { type: String, trim: true, maxlength: 1000 },
		financePricingEditedBy: { type: Schema.Types.ObjectId, ref: 'User' },
		financePricingEditedAt: Date,
		financePricingHistory: [{
			_id: false,
			editor: { type: Schema.Types.ObjectId, ref: 'User' },
			date: Date,
			reason: String,
			before: Schema.Types.Mixed,
			after: Schema.Types.Mixed,
		}],
		reviewHistory: [{
			_id: false,
			status: { type: String, enum: ['Accepted', 'Rejected', 'Returned'] },
			reviewer: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
			date: Date,
			reason: String,
			purchaseOrderReviewed: Boolean,
		}],
		isSOApproved: {
			type: Boolean,
			default: false,
		},

		fulfillmentStatus: {
			type: String,
			enum: [
				'awaiting_approval',
				'ready_for_operations',
				'po_created',
				'in_delivery',
				'delivered',
				'forwarded_to_finance',
				'invoiced',
			],
			default: 'awaiting_approval',
			index: true,
		},

		subtotal: Number,
		
		discount: Number,
		grandTotal: Number,

		createdBy: {
			type: Schema.Types.ObjectId,
			ref: 'User',
		},
		ownershipMessage: {
			type: String,
			trim: true,
		},
		isActive: {
			type: Boolean,
			default: true,
		},
	},
	{ timestamps: true }
);

module.exports = mongoose.model('Order', OrderSchema);
