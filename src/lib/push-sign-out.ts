import { Capacitor } from '@capacitor/core';
import { supabase } from '@/integrations/supabase/client';

// This phone's push token, remembered by usePushNotifications once registration succeeds.
let devicePushToken: string | null = null;

export const rememberDevicePushToken = (token: string | null) => {
  devicePushToken = token;
};

const GIVE_UP_AFTER_MS = 3000;

/**
 * Call BEFORE supabase.auth.signOut(), while the user is still signed in: removes this
 * phone's own row from push_tokens so alerts stop after sign-out.
 * Does nothing on the web, never throws, and gives up after 3 seconds so sign-out is never blocked.
 */
export async function removePushTokenBeforeSignOut(): Promise<void> {
  try {
    if (!Capacitor.isNativePlatform() || !devicePushToken) return;
    const token = devicePushToken;

    const removal = (async () => {
      const { data: { session } } = await supabase.auth.getSession();
      const userId = session?.user?.id;
      if (!userId) return;
      const { error } = await supabase
        .from('push_tokens')
        .delete()
        .eq('user_id', userId)
        .eq('token', token);
      if (error) console.error('[PUSH] Could not remove this phone before sign-out:', error.message);
    })().catch(() => {});

    await Promise.race([
      removal,
      new Promise<void>((resolve) => setTimeout(resolve, GIVE_UP_AFTER_MS)),
    ]);
  } catch {
    // Never block or break sign-out.
  }
}
