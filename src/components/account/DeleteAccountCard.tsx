import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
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
import { formatBrisbaneDate } from "@/lib/brisbane-time";

interface DeletionRequest {
  requested_at: string;
  due_at: string;
  status: "requested" | "completing";
}

interface Status {
  membership_name: string | null;
  upcoming_bookings: number;
  credit_balance: number;
  prepaid_hours: number;
  owns_company_account: boolean;
  has_league_account?: boolean;
  request: DeletionRequest | null;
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
  const queryClient = useQueryClient();

  const [isAdmin, setIsAdmin] = useState<boolean | null>(null);
  const [open, setOpen] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [isWorking, setIsWorking] = useState(false);
  const workingRef = useRef(false);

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

  const statusKey = ["account-deletion-status", userId];
  const statusQuery = useQuery({
    queryKey: statusKey,
    enabled: !!userId && isAdmin === false,
    queryFn: async (): Promise<Status> => {
      const answer = await callDeleteMyAccount({ action: "status" });
      if (!answer.data?.success) throw new Error(explain(answer));
      return answer.data as Status;
    },
  });

  if (!userId || isAdmin !== false) return null;

  const status = statusQuery.data ?? null;
  const request = status?.request ?? null;
  const credit = Number(status?.credit_balance ?? 0);
  const hours = Number(status?.prepaid_hours ?? 0);
  const upcoming = Number(status?.upcoming_bookings ?? 0);

  const openDialog = () => {
    setServerError(null);
    setOpen(true);
    statusQuery.refetch();
  };

  // One request at a time, however often the button is pressed.
  const run = async (action: "request" | "withdraw", doneMessage: string) => {
    if (workingRef.current) return;
    workingRef.current = true;
    setIsWorking(true);
    setServerError(null);
    const answer = await callDeleteMyAccount({ action });
    workingRef.current = false;
    setIsWorking(false);
    if (answer.data?.success) {
      queryClient.setQueryData(statusKey, (old: Status | undefined) =>
        old ? { ...old, request: (answer.data.request as DeletionRequest | null) ?? null } : old,
      );
      queryClient.invalidateQueries({ queryKey: statusKey });
      setOpen(false);
      toast.success(doneMessage);
      return;
    }
    const reason = explain(answer);
    if (open) setServerError(reason);
    else toast.error(reason);
    queryClient.invalidateQueries({ queryKey: statusKey });
  };

  const lossLine =
    credit > 0 && hours > 0
      ? t("account:deleteAccountLoseBoth", { credit: credit.toFixed(2), hours: formatHours(hours) })
      : credit > 0
        ? t("account:deleteAccountLoseCredit", { credit: credit.toFixed(2) })
        : hours > 0
          ? t("account:deleteAccountLoseHours", { hours: formatHours(hours) })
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
                <CardDescription>
                  {request
                    ? request.status === "completing"
                      ? t("account:deleteAccountInProgress")
                      : t("account:deleteAccountRequested", {
                          requested: formatBrisbaneDate(request.requested_at),
                          due: formatBrisbaneDate(request.due_at),
                        })
                    : t("account:deleteAccountDesc")}
                </CardDescription>
              </div>
            </div>
            {statusQuery.isLoading ? (
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            ) : request ? (
              request.status === "requested" && (
                <Button
                  variant="outline"
                  disabled={isWorking}
                  onClick={() => run("withdraw", t("account:deleteAccountWithdrawn"))}
                >
                  {isWorking && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                  {t("account:deleteAccountWithdraw")}
                </Button>
              )
            ) : (
              <Button
                variant="outline"
                className="border-destructive text-destructive hover:bg-destructive hover:text-destructive-foreground"
                onClick={openDialog}
              >
                {t("account:deleteAccountRequestButton")}
              </Button>
            )}
          </div>
        </CardHeader>
      </Card>

      <Dialog open={open} onOpenChange={(next) => !isWorking && setOpen(next)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t("account:deleteAccountDialogTitle")}</DialogTitle>
            <DialogDescription>{t("account:deleteAccountDialogDesc")}</DialogDescription>
          </DialogHeader>

          {!status && !statusQuery.isError && (
            <div className="flex justify-center py-8">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          )}

          {!status && statusQuery.isError && (
            <p className="text-sm text-destructive">
              {(statusQuery.error as Error)?.message || t("account:deleteAccountFailed")}
            </p>
          )}

          {status && (
            <div className="space-y-4">
              <ul className="list-disc space-y-2 pl-5 text-sm">
                <li>{t("account:deleteAccountWithin7")}</li>
                {status.membership_name && (
                  <li>{t("account:deleteAccountMembershipContinues", { name: status.membership_name })}</li>
                )}
                {upcoming > 0 && <li>{t("account:deleteAccountUpcoming", { count: upcoming })}</li>}
                {lossLine && <li>{lossLine}</li>}
                {status.owns_company_account && <li>{t("account:deleteAccountCompanyCloses")}</li>}
                {status.has_league_account && <li>{t("account:deleteAccountLeagueKept")}</li>}
                <li>
                  {t("account:deleteAccountWhatWeDelete")}{" "}
                  <Link to="/privacy" className="underline text-foreground">
                    {t("account:deleteAccountPrivacyLink")}
                  </Link>
                </li>
                <li className="font-medium">{t("account:deleteAccountChangeMind")}</li>
              </ul>

              {serverError && (
                <p role="alert" className="text-sm text-destructive">
                  {serverError}
                </p>
              )}
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={isWorking}>
              {t("account:deleteAccountKeep")}
            </Button>
            {status && (
              <Button
                variant="destructive"
                onClick={() => run("request", t("account:deleteAccountRequestSent"))}
                disabled={isWorking}
              >
                {isWorking && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                {t("account:deleteAccountConfirmButton")}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
