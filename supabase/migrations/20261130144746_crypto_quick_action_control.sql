ALTER TABLE public.crypto_trading_settings
  ADD COLUMN IF NOT EXISTS quick_action_enabled BOOLEAN NOT NULL DEFAULT TRUE;
