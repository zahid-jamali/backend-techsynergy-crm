const mongoose = require('mongoose');
const { Schema } = mongoose;

const schema = new Schema({
	invoice: { type: Schema.Types.ObjectId, ref: 'Invoice', required: true, index: true },
	type: { type: String, enum: ['debit', 'credit'], required: true },
	environment: { type: String, enum: ['sandbox', 'production'], required: true },
	irn: { type: String, required: true },
	originalIrn: { type: String, required: true },
	evidence: { type: String, required: true, maxlength: 1000 },
	documentDate: { type: Date, required: true },
	currency: { type: String, enum: ['PKR', 'USD'], required: true },
	exchangeRate: { type: Number, required: true },
	revenue: { type: Number, required: true, min: 0 },
	salesTax: { type: Number, required: true, min: 0 },
	furtherTax: { type: Number, default: 0, min: 0 },
	extraTax: { type: Number, default: 0, min: 0 },
	fed: { type: Number, required: true, min: 0 },
	grandTotal: { type: Number, required: true, min: 0.01 },
	journal: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
	reviewedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

schema.index({ environment: 1, irn: 1 }, { unique: true });

module.exports = mongoose.model('InvoiceAdjustment', schema);
