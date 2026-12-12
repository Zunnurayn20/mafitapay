CREATE TABLE IF NOT EXISTS public.system_upgrade_settings (
  id integer PRIMARY KEY CHECK (id = 1),
  enabled boolean NOT NULL DEFAULT false,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.system_upgrade_settings (id, enabled)
VALUES (1, false)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.system_upgrade_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.system_upgrade_settings FROM anon, authenticated;
