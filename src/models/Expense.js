import mongoose from "mongoose";
const { Schema, model } = mongoose;

/**
 * A business cost the P&L can't read from an API (hosting, MSG91 top-ups,
 * domain, a designer...), entered by an admin in Settings → Profit & loss.
 * `monthly` costs repeat every month from `date` until `endedAt`.
 */
const ExpenseSchema = new Schema(
  {
    label: { type: String, required: true, trim: true, maxlength: 80 },
    // What was paid, in rupees, GST included.
    amount: { type: Number, required: true, min: 0 },
    // The GST part of `amount`, if the bill shows it (claimable once GST-registered).
    gst: { type: Number, min: 0, default: 0 },
    date: { type: Date, required: true },
    monthly: { type: Boolean, default: false },
    endedAt: { type: Date },
    addedBy: { type: String },
  },
  { versionKey: false, timestamps: true }
);

export default model("Expense", ExpenseSchema);
