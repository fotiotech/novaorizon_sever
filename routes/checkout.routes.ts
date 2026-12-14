import { Router } from "express";
import {
  cancelMyOrder,
  createOrder,
  downloadMyInvoice,
  downloadMyInvoiceDocument,
  getMyInvoice,
  getOrder,
  listMyOrders,
  previewPromotions,
  requestOrderReturn,
  recordPromoUsage,
  startOrderPayment,
  trackOrder,
  validatePromoCode,
} from "../controllers/checkout.controller.js";
import { optionalUser } from "../middleware/auth.middleware.js";
import { asyncHandler } from "../utils/asyncHandler.js";

export const checkoutRouter = Router();

// Public shipment tracking by order number + contact (IP rate-limited). Kept
// above `optionalUser` so a stale session cookie cannot 401 a guest lookup.
checkoutRouter.post("/track", asyncHandler(trackOrder));

checkoutRouter.use(optionalUser);

checkoutRouter.get("/orders", asyncHandler(listMyOrders));
checkoutRouter.post("/orders", asyncHandler(createOrder));
checkoutRouter.get("/orders/:orderNumber", asyncHandler(getOrder));
checkoutRouter.post("/orders/:orderNumber/pay", asyncHandler(startOrderPayment));
checkoutRouter.post("/orders/:orderNumber/cancel", asyncHandler(cancelMyOrder));
checkoutRouter.post("/orders/:orderNumber/return", asyncHandler(requestOrderReturn));
checkoutRouter.get("/orders/:orderNumber/invoice", asyncHandler(getMyInvoice));
checkoutRouter.get("/invoices/:invoiceNumber/download", asyncHandler(downloadMyInvoice));
checkoutRouter.get("/invoices/:invoiceNumber/document", asyncHandler(downloadMyInvoiceDocument));
checkoutRouter.post("/promotions/preview", asyncHandler(previewPromotions));
checkoutRouter.post("/promotions/validate", asyncHandler(validatePromoCode));
checkoutRouter.post("/promotions/usage", asyncHandler(recordPromoUsage));
