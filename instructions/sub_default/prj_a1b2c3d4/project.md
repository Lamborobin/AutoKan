---
capabilities: perm_coding,perm_coding_tester,perm_test_regression,perm_frontend,perm_backend,perm_ux,perm_architect,perm_migrate,perm_code_reader
---

# Project: Velour Online Store

A custom online store that replaces a hosted one. Over time it covers the product catalogue, collections, customer accounts, cart and checkout, orders and returns, an admin panel and editorial content.

The code shows what exists today. If a task assumes something that isn't there, ask instead of inventing it.

## Code

- Structure new code in Clean Architecture layers

## Domain rules

These apply once the part exists.

- **Variants**: a product has at least one variant, with `sku`, `stock`, `size` and `colour`.
- **Stock**: tracked per variant. Reduced when an order is placed, restored on cancellation or return. Log and show stock errors, never hide them.
- **Pricing**: base price on the product, with an optional sale price.
- **Discounts**: only by code, never automatic. A code has a type (`percent` or `fixed`), value, minimum order and usage limit.
- **Orders**: `pending → confirmed → processing → shipped → delivered`. Can be cancelled before `shipped`.
- **Returns**: started by the customer on the account page, once the order is `delivered`. `requested → approved → received → refunded`.
- **Guest checkout**: allowed. Guest orders are linked by email and can be claimed when the customer creates an account.
