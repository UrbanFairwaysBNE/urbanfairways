DROP POLICY IF EXISTS "Service can read all tokens" ON public.push_tokens;

CREATE POLICY "Users can update their own push tokens"
  ON public.push_tokens
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

REVOKE ALL ON public.push_tokens FROM anon;