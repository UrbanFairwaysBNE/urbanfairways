import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useTenant } from "@/config/tenant";

const CONFIRM_WORD = "DELETE";

// Keeps the card out of the published site until account deletion is switched on.
const ACCOUNT_DELETION_ENABLED = false;

interface Preview {
  membership_name: string | null;
  upcoming_bookings: number;
  credit_balance: number;
  prepaid_hours: number;
  owns_company_account: boolean;
  has_league_account?: boolean;
}

type Answer = { data: any; code: string | null; message: string | null };

// supabase.functions.invoke returns { error } rather than throwing, and the
// server's own explanation is in the JSON body on error.context.
const callDeleteMyAccount = async (body: Record<string, unknown>): Promise<Answer> => {
  try {
    const { data, error } = await supabase.functions.invoke("delete-my-account", { body });
    if (!error) return { data, code: null, message: null };
    let parsed: any = null;
    try {
      parsed = await (error as any).context?.json?.();
    } catch {
      parsed = null;
    }
    return { data: null, code: parsed?.code ?? null, message: parsed?.error ?? error.message ?? null };
  } catch (err) {
    return { data: null, code: null, message: err instanceof Error ? err.message : null };
  }
};

const formatHours = (n: number) => String(Number(n.toFixed(2)));

export function DeleteAccountCard() {
  const { t } = useTranslation(["account", "common"]);
  const { user } = useAuth();
  const { tenant } = useTenant();
  const navigate = useNavigate();

  const [isAdmin, setIsAdmin] = useState<boolean | null>(null);
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [confirmWord, setConfirmWord] = useState("");
  const [understood, setUnderstood] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const deletingRef = useRef(false);

  const userId = user?.id;

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    supabase.rpc("has_role", { _user_id: userId, _role: "admin" }).then(({ data, error }) => {
      // If the check fails the card stays hidden; the server refuses admins anyway.
      if (!cancelled) setIsAdmin(error ? null : data === true);
    });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const explain = (answer: Answer) =>
    answer.code
      ? t(`account:deleteAccountError_${answer.code}`, {
          defaultValue: answer.message || t("account:deleteAccountFailed"),
        })
      : answer.message || t("account:deleteAccountFailed");

  const openDialog = async () => {
    setOpen(true);
    setPreview(null);
    setLoadError(null);
    setServerError(null);
    setPassword("");
    setConfirmWord("");
    setUnderstood(false);
    const answer = await callDeleteMyAccount({ action: "preview" });
    if (answer.data?.success) setPreview(answer.data as Preview);
    else setLoadError(explain(answer));
  };

  if (!ACCOUNT_DELETION_ENABLED || !userId || isAdmin !== false) return null;

  const credit = Number(preview?.credit_balance ?? 0);
  const hours = Number(preview?.prepaid_hours ?? 0);
  const upcoming = Number(preview?.upcoming_bookings ?? 0);
  const needsAck = !!preview && (credit > 0 || hours > 0 || !!preview.membership_name);
  const canDelete =
    !!preview && upcoming === 0 && password.length > 0 && confirmWord === CONFIRM_WORD && (!needsAck || understood) && !isDeleting;

  const handleDelete = async () => {
    if (!canDelete || deletingRef.current) return;
    deletingRef.current = true;
    setIsDeleting(true);
    setServerError(null);
    const answer = await callDeleteMyAccount({ action: "delete", confirm: CONFIRM_WORD, password });
    if (answer.data?.success) {
      setOpen(false);
      navigate("/", { replace: true });
      try {
        await supabase.auth.signOut({ scope: "local" });
      } catch {
        // The login no longer exists; the local session is cleared either way.
      }
      toast.success(t("account:deleteAccountDone"));
      return;
    }
    // Failed: show the server's reason and keep them signed in.
    setServerError(explain(answer));
    setPassword("");
    deletingRef.current = false;
    setIsDeleting(false);
  };

  const lossLine =
    credit > 0 && hours > 0
      ? t("account:deleteAccountLoseBoth", { credit: credit.toFixed(2), hours: formatHours(hours), email: tenant.support_email })
      : credit > 0
        ? t("account:deleteAccountLoseCredit", { credit: credit.toFixed(2), email: tenant.support_email })
        : hours > 0
          ? t("account:deleteAccountLoseHours", { hours: formatHours(hours), email: tenant.support_email })
          : null;

  return (
    <>
      <Card>
        <CardHeader>
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-3">
              <div className="h-10 w-10 rounded-lg bg-destructive/10 flex items-center justify-center shrink-0">
                <Trash2 className="h-5 w-5 text-destructive" />
              </div>
              <div>
                <CardTitle>{t("account:deleteAccountTitle")}</CardTitle>
                <CardDescription>{t("account:deleteAccountDesc")}</CardDescription>
              </div>
            </div>
            <Button
              variant="outline"
              className="border-destructive text-destructive hover:bg-destructive hover:text-destructive-foreground"
              onClick={openDialog}
            >
              {t("account:deleteAccountTitle")}
            </Button>
          </div>
        </CardHeader>
      </Card>

      <Dialog open={open} onOpenChange={(next) => !isDeleting && setOpen(next)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t("account:deleteAccountDialogTitle")}</DialogTitle>
            <DialogDescription>{t("account:deleteAccountDialogDesc")}</DialogDescription>
          </DialogHeader>

          {!preview && !loadError && (
            <div className="flex justify-center py-8">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          )}

          {loadError && <p className="text-sm text-destructive">{loadError}</p>}

          {preview && upcoming > 0 && (
            <div className="space-y-4">
              <p className="text-sm">{t("account:deleteAccountUpcoming", { count: upcoming })}</p>
              <Button onClick={() => navigate("/my-bookings")}>{t("account:deleteAccountMyBookings")}</Button>
            </div>
          )}

          {preview && upcoming === 0 && (
            <div className="space-y-4">
              <ul className="list-disc space-y-2 pl-5 text-sm">
                {preview.membership_name && (
                  <li>{t("account:deleteAccountMembershipEnds", { name: preview.membership_name })}</li>
                )}
                {lossLine && <li>{lossLine}</li>}
                {preview.owns_company_account && <li>{t("account:deleteAccountCompanyCloses")}</li>}
                {preview.has_league_account && <li>{t("account:deleteAccountLeagueKept")}</li>}
                <li>
                  {t("account:deleteAccountWhatWeDelete")}{" "}
                  <Link to="/privacy" className="underline text-foreground">
                    {t("account:deleteAccountPrivacyLink")}
                  </Link>
                </li>
                <li className="font-medium">{t("account:deleteAccountCantUndo")}</li>
              </ul>

              <div className="space-y-2">
                <Label htmlFor="delete-account-password">{t("account:password")}</Label>
                <Input
                  id="delete-account-password"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={isDeleting}
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="delete-account-confirm">{t("account:deleteAccountTypeDelete", { word: CONFIRM_WORD })}</Label>
                <Input
                  id="delete-account-confirm"
                  autoComplete="off"
                  autoCapitalize="characters"
                  value={confirmWord}
                  onChange={(e) => setConfirmWord(e.target.value)}
                  disabled={isDeleting}
                />
              </div>

              {needsAck && (
                <div className="flex items-start gap-2">
                  <Checkbox
                    id="delete-account-understood"
                    checked={understood}
                    onCheckedChange={(v) => setUnderstood(v === true)}
                    disabled={isDeleting}
                  />
                  <Label htmlFor="delete-account-understood" className="leading-snug">
                    {t("account:deleteAccountUnderstand")}
                  </Label>
                </div>
              )}

              {serverError && (
                <p role="alert" className="text-sm text-destructive">
                  {serverError}
                </p>
              )}
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={isDeleting}>
              {t("account:deleteAccountKeep")}
            </Button>
            {preview && upcoming === 0 && (
              <Button variant="destructive" onClick={handleDelete} disabled={!canDelete}>
                {isDeleting && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                {t("account:deleteAccountConfirmButton")}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
