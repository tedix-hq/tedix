-- tedix.dev (CMS site tedix-landing) was built from the retired Tedix marketing
-- starter. Since 6b79e62a43 "marketing" names the EmDash marketing scaffold,
-- whose locked layer does not match that source. The "tedix" starter carries
-- the same locked layer the retired starter used, so record the site there.
UPDATE cms_sites
SET template_slug = 'tedix'
WHERE slug = 'tedix-landing' AND template_slug = 'marketing';
