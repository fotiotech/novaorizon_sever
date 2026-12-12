/**
 * Backend promotion property definitions. Keep these codes and validation
 * limits aligned with admin/src/app/lib/validation/calc-fields.ts.
 */
export interface CalcFieldDef {
  code: string;
  name: string;
  type:
    | "text"
    | "textarea"
    | "number"
    | "select"
    | "multi-select"
    | "checkbox"
    | "radio"
    | "boolean"
    | "date"
    | "color"
    | "file"
    | "url";
  isRequired?: boolean;
  options?: string[];
  defaultValue?: any;
  validation?: {
    min?: number;
    max?: number;
    pattern?: string;
    minLength?: number;
    maxLength?: number;
  };
  helpText?: string;
  productPicker?: boolean;
}

export const CALC_FIELDS: Record<string, CalcFieldDef[]> = {
  percentage: [
    {
      code: "percentage",
      name: "Percentage off",
      type: "number",
      isRequired: true,
      validation: { min: 1, max: 100 },
    },
    { code: "maxDiscount", name: "Maximum discount", type: "number" },
  ],
  fixed_amount: [
    {
      code: "amount",
      name: "Amount off",
      type: "number",
      isRequired: true,
      validation: { min: 1 },
    },
    { code: "minOrderAmount", name: "Minimum order amount", type: "number" },
  ],
  buy_x_get_y: [
    {
      code: "buyQuantity",
      name: "Buy quantity",
      type: "number",
      isRequired: true,
      defaultValue: 1,
      validation: { min: 1 },
    },
    {
      code: "getQuantity",
      name: "Get quantity",
      type: "number",
      isRequired: true,
      defaultValue: 1,
      validation: { min: 1 },
    },
    {
      code: "buyProductIds",
      name: "Buy these products",
      type: "multi-select",
      options: [],
      productPicker: true,
      helpText: "Leave empty to apply to any product.",
    },
    {
      code: "getProductIds",
      name: "Give these products",
      type: "multi-select",
      options: [],
      productPicker: true,
      helpText: "Leave empty to give away the cheapest items.",
    },
  ],
  free_shipping: [
    {
      code: "maxShippingCost",
      name: "Maximum shipping covered",
      type: "number",
      helpText: "Optional cap. Leave empty to cover the full shipping cost.",
    },
  ],
  bundle_discount: [
    {
      code: "productIds",
      name: "Bundle products",
      type: "multi-select",
      isRequired: true,
      options: [],
      productPicker: true,
      helpText: "Cart must contain all selected products.",
    },
    {
      code: "bundleQuantity",
      name: "Quantity per product",
      type: "number",
      isRequired: true,
      defaultValue: 1,
      validation: { min: 1 },
    },
    {
      code: "discountAmount",
      name: "Discount amount",
      type: "number",
      isRequired: true,
      validation: { min: 1 },
    },
  ],
};

export const CALC_LABELS: Record<string, string> = {
  percentage: "Percentage off order",
  fixed_amount: "Fixed amount off order",
  buy_x_get_y: "Buy X, get Y",
  free_shipping: "Free shipping",
  bundle_discount: "Bundle discount",
};
