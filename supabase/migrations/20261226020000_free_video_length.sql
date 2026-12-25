-- The Free plan no longer has a 3-minute limit per video: one video can use the
-- whole month's 15 minutes. charge_minutes still refuses a video that is longer
-- than the minutes left. A limit changed by hand is kept.
--
-- Run it before the new code is deployed: the home page no longer mentions the limit.

update public.plans set max_video_sec = monthly_minutes * 60 where id = 'free' and max_video_sec = 180;
