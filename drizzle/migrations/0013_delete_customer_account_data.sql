CREATE OR REPLACE FUNCTION public.delete_customer_account_data(_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _email text;
  _sgt_id integer;
BEGIN
  IF _user_id IS NULL THEN
    RAISE EXCEPTION 'A user id is required';
  END IF;

  IF public.has_role(_user_id, 'admin') THEN
    RAISE EXCEPTION 'Admin accounts cannot be deleted here' USING ERRCODE = '42501';
  END IF;

  -- The login's own email (never the editable profile email), case-insensitive.
  SELECT lower(trim(u.email)) INTO _email FROM auth.users u WHERE u.id = _user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Login not found';
  END IF;
  IF _email = '' THEN
    _email := NULL;
  END IF;

  SELECT p.sgt_user_id INTO _sgt_id FROM public.profiles p WHERE p.user_id = _user_id;

  -- A door code that may still open a door must be revoked on the locks first.
  IF EXISTS (
    SELECT 1 FROM public.door_codes d
    WHERE (d.user_id = _user_id
           OR d.booking_id IN (SELECT b.id FROM public.bookings b WHERE b.user_id = _user_id))
      AND d.provider <> 'manual'
      AND (d.status IN ('active', 'scheduled')
           OR (d.status = 'revoked' AND d.last_error IS NOT NULL))
  ) THEN
    RAISE EXCEPTION 'Live door codes must be revoked before the account data is deleted';
  END IF;

  -- ---------- Delete the customer's own rows ----------
  DELETE FROM public.push_tokens WHERE user_id = _user_id;
  DELETE FROM public.announcement_reads WHERE user_id = _user_id;

  -- Keep the stored upvote totals on other people's posts correct.
  UPDATE public.clubhouse_posts p
     SET upvote_count = GREATEST(p.upvote_count - 1, 0)
   WHERE p.user_id <> _user_id
     AND p.id IN (SELECT u.post_id FROM public.clubhouse_upvotes u WHERE u.user_id = _user_id);
  DELETE FROM public.clubhouse_upvotes WHERE user_id = _user_id;
  DELETE FROM public.clubhouse_comments WHERE user_id = _user_id;
  DELETE FROM public.clubhouse_posts WHERE user_id = _user_id;

  DELETE FROM public.ai_caddy_actions WHERE user_id = _user_id;
  DELETE FROM public.ai_caddy_threads WHERE user_id = _user_id;
  DELETE FROM public.comp_partner_board WHERE user_id = _user_id;
  DELETE FROM public.google_review_rewards WHERE user_id = _user_id;
  DELETE FROM public.loyalty_credits_issued WHERE user_id = _user_id;

  DELETE FROM public.feedback_emails_sent
   WHERE user_id = _user_id OR (_email IS NOT NULL AND lower(email) = _email);
  DELETE FROM public.feedback_responses
   WHERE user_id = _user_id OR (_email IS NOT NULL AND lower(email) = _email);
  DELETE FROM public.comp_survey_responses
   WHERE _email IS NOT NULL AND lower(email) = _email;

  DELETE FROM public.range_shots
   WHERE session_id IN (SELECT s.id FROM public.range_sessions s WHERE s.user_id = _user_id);
  DELETE FROM public.range_sessions WHERE user_id = _user_id;

  DELETE FROM public.door_codes
   WHERE user_id = _user_id
      OR booking_id IN (SELECT b.id FROM public.bookings b WHERE b.user_id = _user_id);

  DELETE FROM public.corporate_staff
   WHERE user_id = _user_id OR (_email IS NOT NULL AND lower(email) = _email);

  -- A company account they own closes, and its staff lose access.
  DELETE FROM public.corporate_staff
   WHERE corporate_id IN (SELECT c.id FROM public.corporate_accounts c WHERE c.owner_user_id = _user_id);
  UPDATE public.corporate_accounts SET is_active = false
   WHERE owner_user_id = _user_id AND is_active;

  DELETE FROM public.marketing_unsubscribes
   WHERE _email IS NOT NULL AND lower(email) = _email;

  IF _sgt_id IS NOT NULL THEN
    DELETE FROM public.sgt_tour_members WHERE user_id = _sgt_id;
    DELETE FROM public.sgt_members WHERE user_id = _sgt_id;
  END IF;

  -- ---------- Remove their identity from the records that stay ----------
  UPDATE public.bookings SET notes = NULL
   WHERE user_id = _user_id AND notes IS NOT NULL;

  UPDATE public.bar_tabs SET customer_name = 'Deleted customer'
   WHERE customer_id = _user_id;

  UPDATE public.adhoc_sms_log SET phone = NULL
   WHERE phone IS NOT NULL
     AND booking_id IN (SELECT b.id FROM public.bookings b
                         WHERE b.user_id = _user_id OR b.client_user_id = _user_id);

  UPDATE public.booking_notification_log SET last_response = NULL, last_error = NULL
   WHERE (last_response IS NOT NULL OR last_error IS NOT NULL)
     AND booking_id IN (SELECT b.id FROM public.bookings b
                         WHERE b.user_id = _user_id OR b.client_user_id = _user_id);

  UPDATE public.pack_lots SET purchaser_email = NULL, purchaser_name = NULL
   WHERE purchaser_user_id = _user_id
      OR (_email IS NOT NULL AND lower(purchaser_email) = _email);
  UPDATE public.pack_lots SET recipient_name = NULL
   WHERE user_id = _user_id AND recipient_name IS NOT NULL;

  -- Gift cards they redeemed lose the recipient's details.
  UPDATE public.gift_cards SET recipient_email = 'deleted', recipient_name = NULL
   WHERE redeemed_by_user_id = _user_id;
  -- Gift cards they bought lose the sender's email only. A card still waiting
  -- to be sent keeps it, because sending the printable copy needs it.
  UPDATE public.gift_cards SET sender_email = NULL
   WHERE _email IS NOT NULL AND lower(sender_email) = _email AND status <> 'scheduled';

  UPDATE public.sgt_weekly_prizes SET profile_user_id = NULL, player_name = 'Former member'
   WHERE profile_user_id = _user_id OR (_sgt_id IS NOT NULL AND player_id = _sgt_id);

  UPDATE public.sgt_monthly_awards SET winner_profile_user_id = NULL, winner_player_name = 'Former member'
   WHERE winner_profile_user_id = _user_id OR (_sgt_id IS NOT NULL AND winner_player_id = _sgt_id);

  UPDATE public.recording_sessions SET player_name = NULL, sgt_user_id = NULL
   WHERE booking_id IN (SELECT b.id FROM public.bookings b
                         WHERE b.user_id = _user_id OR b.client_user_id = _user_id)
      OR (_sgt_id IS NOT NULL AND sgt_user_id = _sgt_id::text);

  -- ---------- Links that would stop the login being deleted ----------
  UPDATE public.announcements SET created_by = NULL WHERE created_by = _user_id;
  UPDATE public.bay_blocks SET created_by = NULL WHERE created_by = _user_id;
  UPDATE public.bay_commands SET created_by = NULL WHERE created_by = _user_id;
  UPDATE public.marketing_campaigns SET created_by = NULL WHERE created_by = _user_id;
  UPDATE public.recording_clips SET created_by = NULL WHERE created_by = _user_id;
  UPDATE public.sgt_monthly_awards SET awarded_by = NULL WHERE awarded_by = _user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_customer_account_data(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.delete_customer_account_data(uuid) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_customer_account_data(uuid) TO service_role;