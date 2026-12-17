# New product messages (Inbound Log, Lark)

1. Someone fills in the form of the internal master ("Master Inventory 总库存 (Internal)": purchase and intake, `Approved by` = who approved the purchase). The question "Which shop?" decides where the product goes.
2. Lark copies the master's products for a shop into that shop's own sheet (tab "From Master 来自总库存"), by itself about once an hour or at once with "Sync Data" in the tab's menu. Read-only copy without costs and suppliers. Taking the shop off a product removes it from the tab.
3. Every 5 minutes pg_cron calls `chuku-lark` `{ action: "inbound_run" }`, only while a shop is switched on. It reads ONLY the shop's sheet: the copied products and the "Assistants 助理" tab (names and hours, plain text, no pings). Each new product goes once to the shop's chat, with its photo.
   Not sent by itself: products from before the master (their SKU is in the older SKU table), products that were there before the switch went on (also when they are taken off and put back later), and names that start with "ZZ TEST". They have a Send button.
4. The run then looks for the product in Chuku's hourly copy of the shop's Whatnot listings and tells the chat once per problem (9 AM-7 PM Pacific): no SKU, another SKU, or not found after 2 days. This needs a Whatnot key for the shop.

Set up on the Keys page: the chat's bot link (kept in Vault), an example message, the on/off switch.
`{ action: "inbound_preview", shop }` says what the next run would send, and sends nothing.
A product is known by the master's row id (Lark writes it in the copy's `SourceID`), so a product that is taken off and put back is not sent twice.

Another shop: make its sheet, a filtered view in the master, the copy of that view in the sheet (leave out costs and suppliers), and an Assistants tab. If the sheet has advanced permissions, give the Lark app "View only" on both tabs (new tabs start with no access). Then add the sheet to `SHEETS` in `chuku-lark`. When you set up the copy in Lark, pick the view first and the columns after: picking a view ticks every column again, costs too, and puts "fields to be added in the future" back on "contains" (it must be "does not contain").
Permissions of the Lark app: `im:resource:upload` and the Bot feature (photos in the message), `contact:user.id:readonly` (tags).
SQL: `inbound.sql`.
