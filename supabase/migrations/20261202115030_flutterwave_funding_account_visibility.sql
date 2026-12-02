ALTER TABLE public.crypto_trading_settings
  ADD COLUMN IF NOT EXISTS flutterwave_accounts_visible BOOLEAN NOT NULL DEFAULT FALSE;
