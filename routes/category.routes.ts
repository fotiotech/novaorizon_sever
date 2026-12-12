import { Router } from "express";
import {
  assignCategoryProperty,
  createCategory,
  deleteCategory,
  deleteCategoryImage,
  getAllAttributeGroups,
  getAllAttributes,
  getAllAttributeSets,
  getCategoriesForTree,
  getCategoryAttributeSetsHandler as getCategoryAttributeSets,
  getCategoryById,
  listCategories,
  listChildren,
  listChildrenByName,
  updateCategory,
} from "../controllers/category.controller.js";
import {
  requireAdmin,
  requireAdminOrSellerWorkspace,
} from "../middleware/auth.middleware.js";
import { asyncHandler } from "../utils/asyncHandler.js";

export const categoryRouter = Router();

// Keep the administrative metadata routes first and explicitly guarded so the
// more general attribute-set route below cannot capture /meta/... paths.
categoryRouter.get(
  "/meta/attribute-sets",
  requireAdmin,
  asyncHandler(getAllAttributeSets),
);
categoryRouter.get(
  "/meta/attribute-groups",
  requireAdmin,
  asyncHandler(getAllAttributeGroups),
);
categoryRouter.get(
  "/meta/attributes",
  requireAdmin,
  asyncHandler(getAllAttributes),
);

// Category attribute definitions are read-only catalog metadata. Sellers need
// these in their selected workspace for dynamic product forms and promotion
// rules; category structure and property assignments remain admin-managed.
categoryRouter.get(
  "/:id/attribute-sets",
  requireAdminOrSellerWorkspace,
  asyncHandler(getCategoryAttributeSets),
);

// Every category endpoint mirrors the original `requireAdmin()` guard.
categoryRouter.use(requireAdmin);

// ── Tree view
categoryRouter.get("/tree", asyncHandler(getCategoriesForTree));

// ── Lookup by parent name (matches original getCategory({ name }))
categoryRouter.get("/name/:name/children", asyncHandler(listChildrenByName));

// ── List + per-parent children
categoryRouter.get("/", asyncHandler(listCategories));
categoryRouter.get("/:id", asyncHandler(getCategoryById));
categoryRouter.get("/:id/children", asyncHandler(listChildren));

// ── Inheritance / properties
categoryRouter.patch("/:id/property", asyncHandler(assignCategoryProperty));

// ── Create / update / delete
categoryRouter.post("/", asyncHandler(createCategory));
categoryRouter.patch("/:id", asyncHandler(updateCategory));
categoryRouter.delete("/:id", asyncHandler(deleteCategory));

// ── Image deletion (POST instead of DELETE-with-body for proxy safety)
categoryRouter.post("/:id/images/delete", asyncHandler(deleteCategoryImage));
