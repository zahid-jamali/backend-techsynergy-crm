const express = require("express");
const cors = require("cors");
const mongoose = require("mongoose");
require("dotenv").config({ quiet: true });
const connectDB = require("./configs/conn.js");
const userRoutes = require("./routes/userRoutes.js");
const accountRoutes = require("./routes/accountRoutes.js");
const contactRoutes = require("./routes/contactRoutes");
const dealRoutes = require("./routes/dealRoutes");
const quoteRoutes = require("./routes/quoteRoutes");
const productRoutes = require("./routes/productRoutes");
const vendorRoutes = require("./routes/vendorRoutes");
const poToVendorRoutes = require("./routes/poToVendorRoutes");
const invoiceRoutes = require("./routes/invoiceRoutes");
const salesTargetRoutes = require("./routes/salesTargetRoutes");
const dashboardRoutes = require("./routes/dashboardRoutes");
const orderRoutes = require("./routes/orderRoutes");
const deliveryRoutes = require("./routes/deliveryRoutes");
const financeRoutes = require("./routes/financeRoutes");
const ledgerRoutes = require("./routes/ledgerRoutes");
const workspaceRoutes = require("./routes/workspaceRoutes");
const priceQueryRoutes = require("./routes/priceQueryRoutes");

const app = express();
// Behind Vercel / a reverse proxy: use the client IP for rate limiting.
app.set("trust proxy", 1);
app.disable("x-powered-by");
const origins = (process.env.API_CORS_ORIGINS || "").split(",").map((origin) => origin.trim()).filter(Boolean);
app.use(cors({ origin: origins.length ? origins : "*" }));
app.use(express.json({ limit: "2mb" }));
app.get("/health", (_req, res) => res.json({ message: "API is running" }));
app.get("/ready", (_req, res) => {
  const ready = mongoose.connection.readyState === 1;
  res.status(ready ? 200 : 503).json({ ready });
});

// The serverless entry point exports app and connects on the first API request.
app.use("/api", async (_req, res, next) => {
  try {
    await connectDB();
    next();
  } catch {
    res.status(503).json({ msg: "Database unavailable" });
  }
});

app.use("/api/user/", userRoutes);
app.use("/api/account/", accountRoutes);
app.use("/api/contact/", contactRoutes);
app.use("/api/deals/", dealRoutes);
app.use("/api/quotes/", quoteRoutes);
app.use("/api/products/", productRoutes);
app.use("/api/vendors/", vendorRoutes);
app.use("/api/potovendor/", poToVendorRoutes);
app.use("/api/invoice/", invoiceRoutes);
app.use("/api/sales-target/", salesTargetRoutes);
app.use("/api/dashboard/", dashboardRoutes);
app.use("/api/orders/", orderRoutes);
app.use("/api/deliveries/", deliveryRoutes);
app.use("/api/finance/", financeRoutes);
app.use("/api/finance/", ledgerRoutes);
app.use("/api/workspace/", workspaceRoutes);
app.use("/api/price-queries/", priceQueryRoutes);

// for static PO rendering
// app.use('/uploads', express.static('uploads'));

async function start() {
  const port = Number(process.env.PORT || 2222);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
  if (process.env.NODE_ENV === "production" && (!process.env.JWT_SECRET || !origins.length)) {
    throw new Error("JWT_SECRET and API_CORS_ORIGINS are required for the production listener");
  }
  await connectDB();
  const server = app.listen(port, "0.0.0.0", () => console.log(`CRM API listening on port ${port}`));
  const shutdown = () => {
    const deadline = setTimeout(() => process.exit(1), 20000);
    deadline.unref();
    server.close(async () => {
      try {
        await mongoose.disconnect();
        clearTimeout(deadline);
      } catch {
        process.exitCode = 1;
      }
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

if (require.main === module) {
  start().catch((error) => {
    console.error("CRM startup failed:", error.message);
    process.exit(1);
  });
}

module.exports = app;
