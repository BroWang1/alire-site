# Missing SKU messages (Lark) and the Missing SKUs page

When packing slips print no SKU for a product, the packer sees no bin. Chuku tells a Lark group, and people fill the SKU in.

1. The label sorter stores the slip rows of a dropped PDF (`items.sku = ''` = the slip printed none).
2. Every 5 minutes pg_cron calls `chuku-4seller` `{ action: "sku_alert_run" }`, only while a group is connected.
3. Products nobody has decided about go out in one message: once, and once more after 2 days (9 AM-7 PM Pacific). Products with a suggested match are only counted. Only rows with a real Whatnot order number count, and the message uses Whatnot's own title.
4. The button opens `/tool/chuku/skus/`. A choice there is an approved row in `sku_matches`, which the label sorter already uses.

Set up on the Keys page: the group bot's webhook link (kept in Vault) and the people who may fill in SKUs (`sku_helpers`: that page only).
SQL: `sku-alerts.sql`. A Lark custom bot only posts: replies in the chat never reach Chuku.
