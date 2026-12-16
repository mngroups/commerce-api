-- New shops start with every homepage section. Drafts still on the old two-section default get the
-- same. Buyers see none of the added ones until they are filled (the contact card: until the shop
-- has a WhatsApp number), and nothing at all before the draft is published.
UPDATE "storefront_configs"
SET "draft" = jsonb_set("draft", '{home,sections}',
  jsonb_build_array(
    "draft" #> '{home,sections,0}',
    '{"id":"usp","type":"usp","model":"theme","visible":true,"content":{"items":[]}}'::jsonb,
    '{"id":"featured-categories","type":"featured_categories","model":"theme","visible":true,"content":{"title":"Kategori","category_ids":[]}}'::jsonb,
    "draft" #> '{home,sections,1}',
    '{"id":"featured-products","type":"featured_products","model":"theme","visible":true,"content":{"title":"Produk pilihan","product_ids":[]}}'::jsonb,
    '{"id":"promo-banner","type":"promo_banner","model":"theme","visible":true,"content":{}}'::jsonb,
    '{"id":"testimonials","type":"testimonials","model":"theme","visible":true,"content":{"items":[]}}'::jsonb,
    '{"id":"about","type":"about","model":"theme","visible":true,"content":{"title":"Tentang kami","text":""}}'::jsonb,
    '{"id":"contact","type":"contact","model":"whatsapp_card","visible":true,"content":{"title":"Hubungi kami"}}'::jsonb
  ))
WHERE jsonb_array_length("draft" #> '{home,sections}') = 2
  AND "draft" #>> '{home,sections,0,id}' = 'hero'
  AND "draft" #>> '{home,sections,1,id}' = 'new-arrivals';
