# Missing SKU messages (Lark) and the Missing SKUs page

When packing slips print no SKU for a product, or one 4Seller does not have, the packer sees no bin. Chuku sends a Lark group a table (product, SKU in 4Seller, what to update in Whatnot), and people fill the SKU in.

1. The label sorter stores the slip rows of a dropped PDF (`items.sku = ''` = the slip printed none).
2. Every 5 minutes pg_cron calls `chuku-4seller` `{ action: "sku_alert_run" }`, only while a group is connected.
3. These products go out in one table: once, and once more after 2 days if nobody gave a SKU or a newer order still prints it wrong (9 AM-7 PM Pacific). A SKU that is only suggested is marked "a guess". What does not fit in one message goes 5 minutes later. Before a SKU is called unknown, 4Seller itself is asked; when it cannot be read, only products with no SKU go out. Only rows with a real Whatnot order number count, the message uses Whatnot's own title, and a slip's SKU is shown only when it looks like a code. If Lark refuses the table, the same goes out as a list.
4. The button opens `/tool/chuku/skus/`. A choice there is an approved row in `sku_matches`. Since 2026-12-21 the label sorter no longer reads that list: it finds a shelf only by the SKU the slip prints (from the Lark master), so the SKU has to be put on the Whatnot listing.

Set up on the Keys page: the group bot's webhook link (kept in Vault) and the people who may fill in SKUs (`sku_helpers`: that page only).
SQL: `sku-alerts.sql`. A Lark custom bot only posts: replies in the chat never reach Chuku.
