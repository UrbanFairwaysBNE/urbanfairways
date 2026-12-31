CREATE TABLE public.account_deletion_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- No foreign key on purpose: the record survives the deleted login as a random id.
  user_id uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
  status text NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested', 'completing', 'completed', 'withdrawn')),
  withdrawn_at timestamptz,
  completed_at timestamptz,
  completed_by uuid,
  email_sent_at timestamptz,
  -- Set while an admin's completion is running, so two admins can't run the same one at once.
  claimed_at timestamptz
);

COMMENT ON TABLE public.account_deletion_requests IS
  'Customer requests to delete their account, completed by an admin. Holds no name, email or phone.';

-- One open request per user.
CREATE UNIQUE INDEX account_deletion_requests_one_open_per_user
  ON public.account_deletion_requests (user_id)
  WHERE status IN ('requested', 'completing');

CREATE INDEX account_deletion_requests_user_requested_idx
  ON public.account_deletion_requests (user_id, requested_at DESC);

REVOKE ALL ON public.account_deletion_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.account_deletion_requests TO authenticated;
GRANT ALL ON public.account_deletion_requests TO service_role;

ALTER TABLE public.account_deletion_requests ENABLE ROW LEVEL SECURITY;

-- Read only: own rows, or any row for an admin. No insert, update or delete policy:
-- only the service role writes.
CREATE POLICY "Users read own deletion requests, admins read all"
  ON public.account_deletion_requests
  FOR SELECT
  TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR (SELECT public.has_role((SELECT auth.uid()), 'admin'))
  );