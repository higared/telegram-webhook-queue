-- v3.1：租借+确认模式。/pull 只把消息租出去几分钟，不再标记已送达；
-- 确认后直接删掉，所以 delivered 列不再用，留着不动。
ALTER TABLE updates ADD COLUMN leased_until INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_updates_lease
  ON updates(user_key, delivered, leased_until, update_id);
