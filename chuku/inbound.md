# New product messages (Inbound Log, Lark)

1. Someone fills in the Lark form. The question "Which shop?" says whose chat gets the message.
2. Every 5 minutes pg_cron calls `chuku-lark` `{ action: "inbound_run" }`, only while a shop is switched on. Each new product goes once to the chat of every shop ticked on it, with its photo and tags. Only products added after the switch went on; older ones have a Send button.
3. The run then looks for the product in Chuku's hourly copy of the shop's Whatnot listings and tells the chat once per problem (9 AM-7 PM Pacific): no SKU, another SKU, or not found after 2 days. This needs a Whatnot key for the shop.

Set up on the Keys page, no code needed: the chat's bot link (kept in Vault), who is named, "@all" for the whole chat (needs no ids), an example message, the on/off switch.
A tag needs the person's Lark id. Chuku asks Lark for it by email or phone and keeps only the id.
Permissions of the Lark app: `im:resource:upload` and the Bot feature (photos in the message), `contact:user.id:readonly` (tags).
SQL: `inbound.sql`.
