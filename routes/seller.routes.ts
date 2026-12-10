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
import { updateSellerCreatedProduct } from "../controllers/product.controller.js";
import {
  createMyStoreCollection,
  createMyStorePromotion,
  deleteMyStoreCollection,
  deleteMyStorePromotion,
  getMyStorefrontContent,
  updateMyStoreCollection,
  updateMyStorePromotion,
} from "../controllers/seller-storefront.controller.js";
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
sellerRouter.get("/me/payout-details", requireSellerStoreMember, asyncHandler(getMySellerPayoutDetails));
sellerRouter.patch("/me/payout-details", requireSellerStoreMember, asyncHandler(updateMySellerPayoutDetails));
sellerRouter.get("/me/payout-batches", requireSellerStoreMember, asyncHandler(getMySellerPayoutBatches));

sellerRouter.get("/me/listings", requireActiveSeller, asyncHandler(listMyListings));
sellerRouter.post("/me/listings", requireActiveSeller, asyncHandler(createListing));
sellerRouter.patch("/me/listings/:listingId", requireActiveSeller, asyncHandler(updateMyListing));
sellerRouter.get("/me/catalog/barcode/:barcode", requireActiveSeller, asyncHandler(lookupCatalogBarcode));
sellerRouter.get("/me/catalog/search", requireActiveSeller, asyncHandler(searchSellerCatalog));
sellerRouter.get("/me/catalog/products/:productId", requireActiveSeller, asyncHandler(getSellerCatalogProduct));
sellerRouter.get("/me/catalog/products/:productId/edit-request", requireActiveSeller, asyncHandler(getSellerProductEditRequest));
sellerRouter.post("/me/catalog/products/:productId/edit-request", requireActiveSeller, asyncHandler(submitSellerProductEditRequest));
sellerRouter.patch("/me/catalog-products/:productId", requireActiveSeller, asyncHandler(updateSellerCreatedProduct));
sellerRouter.get("/me/catalog/schema/:categoryId", requireActiveSeller, asyncHandler(getSellerCatalogSchema));
sellerRouter.get("/me/brand-requests", requireActiveSeller, asyncHandler(listMyBrandRequests));
sellerRouter.post("/me/brand-requests", requireActiveSeller, asyncHandler(createBrandRequest));
sellerRouter.post("/me/catalog-products", requireActiveSeller, asyncHandler(createCatalogProduct));
sellerRouter.get("/me/storefront", requireActiveSeller, asyncHandler(getMyStorefrontContent));
sellerRouter.post("/me/storefront/collections", requireActiveSeller, asyncHandler(createMyStoreCollection));
sellerRouter.patch("/me/storefront/collections/:collectionId", requireActiveSeller, asyncHandler(updateMyStoreCollection));
sellerRouter.delete("/me/storefront/collections/:collectionId", requireActiveSeller, asyncHandler(deleteMyStoreCollection));
sellerRouter.post("/me/storefront/promotions", requireActiveSeller, asyncHandler(createMyStorePromotion));
sellerRouter.patch("/me/storefront/promotions/:promotionId", requireActiveSeller, asyncHandler(updateMyStorePromotion));
sellerRouter.delete("/me/storefront/promotions/:promotionId", requireActiveSeller, asyncHandler(deleteMyStorePromotion));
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
sellerRouter.patch("/admin/payouts/:payoutId/reconcile", requireAdmin, asyncHandler(reconcileSellerPayout));
sellerRouter.patch("/admin/payout-batches/:batchId/reconcile", requireAdmin, asyncHandler(reconcileSellerPayoutBatch));
sellerRouter.get("/admin/brand-requests", requireAdmin, asyncHandler(listBrandRequests));
sellerRouter.patch("/admin/brand-requests/:requestId/review", requireAdmin, asyncHandler(reviewBrandRequest));
