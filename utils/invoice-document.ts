import type { Response } from "express";

/**
 * Self-contained printable invoice document (inline CSS, no external assets).
 * Used by the admin invoice download and the customer storefront download.
 * Values are HTML-escaped so customer-owned text cannot break the markup.
 */

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function money(value: unknown): string {
  const amount = Number(value);
  const safe = Number.isFinite(amount) ? Math.round(amount) : 0;
  return `${safe.toLocaleString("en-US")} XAF`;
}

function formatDate(value: unknown): string {
  if (!value) return "—";
  const date = new Date(value as string | number | Date);
  if (!Number.isFinite(date.getTime())) return "—";
  return date.toLocaleString("en-GB", {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function addressLines(address: any): string[] {
  if (!address) return [];
  return [
    address.street,
    address.address,
    address.city,
    address.region,
    address.country,
  ]
    .map((line) => String(line ?? "").trim())
    .filter((line, index, lines) => line && lines.indexOf(line) === index);
}

function addressBlock(address: any): string {
  const lines = addressLines(address);
  if (lines.length === 0) return "<p class=\"muted\">Not provided</p>";
  return lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("");
}

function statusLabel(status: unknown): string {
  const value = String(status ?? "issued").toLowerCase();
  if (value === "paid") return "Paid";
  if (value === "cancelled") return "Cancelled";
  return "Issued";
}

export interface InvoiceDocumentOptions {
  /** Adds Content-Disposition attachment so browsers download the file. */
  download?: boolean;
  /** Overrides the generated timestamp (defaults to now). */
  generatedAt?: Date;
}

export function renderInvoiceDocument(
  invoice: any,
  generatedAt: Date = new Date(),
): string {
  const invoiceNumber = String(invoice?.invoiceNumber ?? "invoice");
  const products: any[] = Array.isArray(invoice?.products) ? invoice.products : [];

  const rows = products
    .map((product: any) => {
      const quantity = Number(product?.quantity) || 0;
      const price = Number(product?.price) || 0;
      return `<tr>
        <td>${escapeHtml(product?.name ?? "Item")}</td>
        <td class="num">${escapeHtml(quantity)}</td>
        <td class="num">${escapeHtml(money(price))}</td>
        <td class="num">${escapeHtml(money(price * quantity))}</td>
      </tr>`;
    })
    .join("\n");

  const emptyRow =
    products.length === 0
      ? `<tr><td colspan="4" class="muted">No line items recorded.</td></tr>`
      : "";

  const totalRows: Array<[string, unknown]> = [
    ["Subtotal", invoice?.subtotal],
    ["Discount", invoice?.discount ? -Math.abs(Number(invoice.discount)) : 0],
    ["Tax", invoice?.tax],
    ["Shipping", invoice?.shippingCost],
    ["Total", invoice?.total],
  ];

  const totals = totalRows
    .map(([label, value], index) => {
      const isTotal = index === totalRows.length - 1;
      return `<tr${isTotal ? ' class="total-row"' : ""}>
        <td>${escapeHtml(label)}</td>
        <td class="num">${escapeHtml(money(value))}</td>
      </tr>`;
    })
    .join("\n");

  const status = String(invoice?.status ?? "issued").toLowerCase();

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Invoice ${escapeHtml(invoiceNumber)} — Novaorizon</title>
<style>
  :root { color-scheme: only light; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 32px 20px;
    background: #f4f5f7;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    color: #1f2937;
    font-size: 13px;
    line-height: 1.5;
  }
  .sheet {
    max-width: 820px;
    margin: 0 auto;
    background: #ffffff;
    border: 1px solid #e5e7eb;
    border-radius: 12px;
    padding: 36px 40px;
    box-shadow: 0 6px 24px rgba(15, 23, 42, 0.06);
  }
  header { display: flex; align-items: flex-start; justify-content: space-between; gap: 24px; }
  .brand { font-size: 22px; font-weight: 700; letter-spacing: 0.04em; color: #111827; }
  .brand small { display: block; font-size: 11px; font-weight: 500; letter-spacing: 0.12em; color: #6b7280; text-transform: uppercase; margin-top: 4px; }
  .doc-title { text-align: right; }
  .doc-title h1 { margin: 0; font-size: 24px; letter-spacing: 0.06em; text-transform: uppercase; color: #111827; }
  .doc-title p { margin: 4px 0 0; color: #4b5563; }
  .status {
    display: inline-block;
    margin-top: 8px;
    padding: 3px 10px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    background: ${status === "paid" ? "#dcfce7" : status === "cancelled" ? "#fee2e2" : "#e0e7ff"};
    color: ${status === "paid" ? "#166534" : status === "cancelled" ? "#991b1b" : "#3730a3"};
  }
  .meta { display: grid; grid-template-columns: repeat(3, 1fr); gap: 18px; margin: 28px 0; }
  .meta h2 { margin: 0 0 6px; font-size: 11px; letter-spacing: 0.1em; text-transform: uppercase; color: #6b7280; }
  .meta p { margin: 2px 0; }
  .muted { color: #9ca3af; }
  .parties { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-bottom: 28px; }
  .parties h2 { margin: 0 0 6px; font-size: 11px; letter-spacing: 0.1em; text-transform: uppercase; color: #6b7280; }
  .parties p { margin: 2px 0; }
  table.items { width: 100%; border-collapse: collapse; margin-bottom: 20px; }
  table.items th {
    text-align: left;
    padding: 8px 10px;
    font-size: 11px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: #6b7280;
    border-bottom: 1px solid #e5e7eb;
  }
  table.items td { padding: 9px 10px; border-bottom: 1px solid #f3f4f6; vertical-align: top; }
  table.items .num { text-align: right; white-space: nowrap; }
  .totals { width: 320px; margin-left: auto; border-collapse: collapse; }
  .totals td { padding: 6px 10px; }
  .totals .num { text-align: right; white-space: nowrap; }
  .totals .total-row td { border-top: 2px solid #111827; font-size: 15px; font-weight: 700; color: #111827; padding-top: 10px; }
  .notes { margin-top: 28px; padding-top: 18px; border-top: 1px solid #e5e7eb; color: #4b5563; }
  .notes h2 { margin: 0 0 6px; font-size: 11px; letter-spacing: 0.1em; text-transform: uppercase; color: #6b7280; }
  footer { margin-top: 30px; padding-top: 14px; border-top: 1px solid #e5e7eb; color: #9ca3af; font-size: 11px; display: flex; justify-content: space-between; gap: 16px; }
  @media print {
    body { background: #ffffff; padding: 0; }
    .sheet { border: none; border-radius: 0; box-shadow: none; padding: 0; max-width: none; }
  }
</style>
</head>
<body>
<div class="sheet">
  <header>
    <div class="brand">NOVAORIZON<small>Marketplace</small></div>
    <div class="doc-title">
      <h1>Invoice</h1>
      <p>${escapeHtml(invoiceNumber)}</p>
      <span class="status">${escapeHtml(statusLabel(invoice?.status))}</span>
    </div>
  </header>

  <section class="meta">
    <div>
      <h2>Invoice number</h2>
      <p>${escapeHtml(invoiceNumber)}</p>
    </div>
    <div>
      <h2>Order number</h2>
      <p>${escapeHtml(invoice?.orderNumber ?? "—")}</p>
    </div>
    <div>
      <h2>Issued</h2>
      <p>${escapeHtml(formatDate(invoice?.issuedAt))}</p>
    </div>
    <div>
      <h2>Payment method</h2>
      <p>${escapeHtml(invoice?.paymentMethod ?? "—")}</p>
    </div>
    <div>
      <h2>Payment status</h2>
      <p>${escapeHtml(statusLabel(invoice?.status))}${invoice?.paidAt ? ` · ${escapeHtml(formatDate(invoice.paidAt))}` : ""}</p>
    </div>
    <div>
      <h2>Billed to</h2>
      <p>${escapeHtml(`${invoice?.firstName ?? ""} ${invoice?.lastName ?? ""}`.trim() || "Customer")}</p>
      <p>${escapeHtml(invoice?.email ?? "")}</p>
    </div>
  </section>

  <section class="parties">
    <div>
      <h2>Billing address</h2>
      ${addressBlock(invoice?.billingAddress)}
    </div>
    <div>
      <h2>Shipping address</h2>
      ${addressBlock(invoice?.shippingAddress)}
    </div>
  </section>

  <table class="items">
    <thead>
      <tr>
        <th>Item</th>
        <th class="num">Qty</th>
        <th class="num">Unit price</th>
        <th class="num">Line total</th>
      </tr>
    </thead>
    <tbody>
      ${rows || emptyRow}
    </tbody>
  </table>

  <table class="totals">
    <tbody>
      ${totals}
    </tbody>
  </table>

  ${
    invoice?.notes
      ? `<section class="notes"><h2>Notes</h2><p>${escapeHtml(invoice.notes)}</p></section>`
      : ""
  }

  <footer>
    <span>Novaorizon · Thank you for your purchase.</span>
    <span>Generated ${escapeHtml(formatDate(generatedAt))}</span>
  </footer>
</div>
</body>
</html>`;
}

/** Sends the printable invoice with the correct content headers. */
export function sendInvoiceDocument(
  res: Response,
  invoice: any,
  options: InvoiceDocumentOptions = {},
): void {
  const invoiceNumber = String(invoice?.invoiceNumber ?? "invoice");
  const safeName = invoiceNumber.replace(/[^a-z0-9._-]+/gi, "-");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (options.download) {
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeName}.html"`,
    );
  }
  res.send(renderInvoiceDocument(invoice, options.generatedAt));
}

export function isDocumentDownload(req: { query: Record<string, unknown> }): boolean {
  return String(req.query?.download ?? "") === "1";
}
