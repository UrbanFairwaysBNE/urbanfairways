-- sgt_api_config: no direct access for visitors or signed-in customers.
-- RLS stays on with no policy; the service role bypasses RLS, so the league functions keep working.
DROP POLICY IF EXISTS "Authenticated users can read sgt_api_config" ON public.sgt_api_config;
DROP POLICY IF EXISTS "Service role can manage API config" ON public.sgt_api_config;
ALTER TABLE public.sgt_api_config ENABLE ROW LEVEL SECURITY;

-- system_settings: only admins can read it. The UPDATE policy is left as it is.
DROP POLICY IF EXISTS "Anyone can read system settings" ON public.system_settings;
CREATE POLICY "Admins can read system settings"
  ON public.system_settings
  FOR SELECT
  TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));