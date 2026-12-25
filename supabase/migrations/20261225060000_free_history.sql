-- Translation history on the free plan too: each finished translation is kept for 30 days.
-- Translations made before this were never stored, so they don't appear.
--
-- Run this after the new code is deployed: until then the privacy policy on the site
-- says that nothing is stored on the free plan.

update public.plans set history_days = 30 where id = 'free' and history_days is null;
