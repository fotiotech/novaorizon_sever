import { Router } from "express";
import {
  applyAsSeller,
  createMyStore,
  cancelAdminSellerFulfillment,
  createBrandRequest,
  createAdminSellerStore,
  createCatalogProduct,
  createListing,
  getMySeller,
  listMyStores,
  getAdminSellerStore,
  getSellerCatalogSchema,
  getSellerCatalogProduct,
  getSellerProductEditRequest,
  submitSellerProductEditRequest,
  listBrandRequests,
  listAdminSellerStores,
  listMyBrandRequests,
  listMyListings,
  listMySellerOrders,
  listSellerPickerProducts,
  lookupCatalogBarcode,
  reviewBrandRequest,
  searchSellerCatalog,
  updateMyListing,
  updateMyStoreDetails,
  updateAdminSellerStore,
  updateAdminSellerStatus,
  transferAdminSellerStoreOwner,
  updateMySellerOrder,
} from "../controllers/seller.controller.js";
import {
  getMySellerPayoutDetails,
  getMySellerPayoutBatches,
  getAdminSellerPayoutBatches,
  getAdminPlatformPayoutBatches,
  reconcileSellerPayout,
  reconcileSellerPayoutBatch,
  updateMySellerPayoutDetails,
} from "../controllers/seller-payout.controller.js";
import {
  createMyStoreCarrier,
  deleteMyStoreCarrier,
  getMyStoreCarriers,
  updateMyStoreCarrier,
} from "../controllers/carrier.controller.js";
import {
  getSellerOnboarding,
  saveSellerOnboardingAccount,
  saveSellerOnboardingPayment,
  saveSellerOnboardingStore,
  submitSellerOnboarding,
} from "../controllers/seller-onboarding.controller.js";
import { updateSellerCreatedProduct } from "../controllers/product.controller.js";
import {
  requireAdmin,
  requireActiveSeller,
  requireSellerStoreMember,
  requireStoreAccount,
} from "../middleware/auth.middleware.js";
import { asyncHandler } from "../utils/asyncHandler.js";

export const sellerRouter = Router();

sellerRouter.get("/me", requireStoreAccount, asyncHandler(getMySeller));
sellerRouter.get("/me/stores", requireStoreAccount, asyncHandler(listMyStores));
sellerRouter.post("/me/stores", requireStoreAccount, asyncHandler(createMyStore));
sellerRouter.patch("/me/stores/:storeId", requireStoreAccount, asyncHandler(updateMyStoreDetails));
sellerRouter.get("/me/carriers", requireActiveSeller, asyncHandler(getMyStoreCarriers));
sellerRouter.post("/me/carriers", requireActiveSeller, asyncHandler(createMyStoreCarrier));
sellerRouter.patch("/me/carriers/:carrierId", requireActiveSeller, asyncHandler(updateMyStoreCarrier));
sellerRouter.delete("/me/carriers/:carrierId", requireActiveSeller, asyncHandler(deleteMyStoreCarrier));
sellerRouter.post("/apply", requireStoreAccount, asyncHandler(applyAsSeller));
sellerRouter.get(
  "/onboarding",
  requireStoreAccount,
  asyncHandler(getSellerOnboarding),
);
sellerRouter.patch(
  "/onboarding/account",
  requireStoreAccount,
  asyncHandler(saveSellerOnboardingAccount),
);
sellerRouter.patch(
  "/onboarding/store",
  requireStoreAccount,
  asyncHandler(saveSellerOnboardingStore),
);
sellerRouter.patch(
  "/onboarding/payment",
  requireStoreAccount,
  asyncHandler(saveSellerOnboardingPayment),
);
sellerRouter.post(
  "/onboarding/submit",
  requireStoreAccount,
  asyncHandler(submitSellerOnboarding),
);
sellerRouter.get("/me/payout-details", requireSellerStoreMember, asyncHandler(getMySellerPayoutDetails));
sellerRouter.patch("/me/payout-details", requireSellerStoreMember, asyncHandler(updateMySellerPayoutDetails));
sellerRouter.get("/me/payout-batches", requireSellerStoreMember, asyncHandler(getMySellerPayoutBatches));

sellerRouter.get("/me/listings", requireActiveSeller, asyncHandler(listMyListings));
sellerRouter.post("/me/listings", requireActiveSeller, asyncHandler(createListing));
sellerRouter.patch("/me/listings/:listingId", requireActiveSeller, asyncHandler(updateMyListing));
sellerRouter.get("/me/catalog/barcode/:barcode", requireActiveSeller, asyncHandler(lookupCatalogBarcode));
sellerRouter.get("/me/catalog/search", requireActiveSeller, asyncHandler(searchSellerCatalog));
sellerRouter.get("/me/catalog/picker", requireActiveSeller, asyncHandler(listSellerPickerProducts));
sellerRouter.get("/me/catalog/products/:productId", requireActiveSeller, asyncHandler(getSellerCatalogProduct));
sellerRouter.get("/me/catalog/products/:productId/edit-request", requireActiveSeller, asyncHandler(getSellerProductEditRequest));
sellerRouter.post("/me/catalog/products/:productId/edit-request", requireActiveSeller, asyncHandler(submitSellerProductEditRequest));
sellerRouter.patch("/me/catalog-products/:productId", requireActiveSeller, asyncHandler(updateSellerCreatedProduct));
sellerRouter.get("/me/catalog/schema/:categoryId", requireActiveSeller, asyncHandler(getSellerCatalogSchema));
sellerRouter.get("/me/brand-requests", requireActiveSeller, asyncHandler(listMyBrandRequests));
sellerRouter.post("/me/brand-requests", requireActiveSeller, asyncHandler(createBrandRequest));
sellerRouter.post("/me/catalog-products", requireActiveSeller, asyncHandler(createCatalogProduct));
sellerRouter.get("/me/orders", requireSellerStoreMember, asyncHandler(listMySellerOrders));
sellerRouter.patch("/me/orders/:orderNumber/fulfillment", requireSellerStoreMember, asyncHandler(updateMySellerOrder));

sellerRouter.get("/admin/stores", requireAdmin, asyncHandler(listAdminSellerStores));
sellerRouter.post("/admin/stores", requireAdmin, asyncHandler(createAdminSellerStore));
sellerRouter.get("/admin/stores/:sellerId", requireAdmin, asyncHandler(getAdminSellerStore));
sellerRouter.patch("/admin/stores/:sellerId", requireAdmin, asyncHandler(updateAdminSellerStore));
sellerRouter.patch("/admin/stores/:sellerId/owner", requireAdmin, asyncHandler(transferAdminSellerStoreOwner));
sellerRouter.patch("/admin/stores/:sellerId/status", requireAdmin, asyncHandler(updateAdminSellerStatus));
sellerRouter.patch("/admin/stores/:sellerId/orders/:orderNumber/cancel", requireAdmin, asyncHandler(cancelAdminSellerFulfillment));
sellerRouter.get("/admin/stores/:sellerId/payout-batches", requireAdmin, asyncHandler(getAdminSellerPayoutBatches));
sellerRouter.get("/admin/payout-batches", requireAdmin, asyncHandler(getAdminPlatformPayoutBatches));
sellerRouter.patch("/admin/payouts/:payoutId/reconcile", requireAdmin, asyncHandler(reconcileSellerPayout));
sellerRouter.patch("/admin/payout-batches/:batchId/reconcile", requireAdmin, asyncHandler(reconcileSellerPayoutBatch));
sellerRouter.get("/admin/brand-requests", requireAdmin, asyncHandler(listBrandRequests));
sellerRouter.patch("/admin/brand-requests/:requestId/review", requireAdmin, asyncHandler(reviewBrandRequest));
