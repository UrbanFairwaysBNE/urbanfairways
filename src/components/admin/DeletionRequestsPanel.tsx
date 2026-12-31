import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Trash2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { formatBrisbane, formatBrisbaneDate } from "@/lib/brisbane-time";

export const DELETION_REQUESTS_COUNT_KEY = ["deletion-requests-count"];
const LIST_KEY = ["deletion-requests"];
const CONFIRM_WORD = "DELETE";

interface OpenRequest {
  id: string;
  requested_at: string;
  due_at: string;
  status: "requested" | "completing";
  email_sent: boolean;
  login_exists: boolean;
  name: string | null;
  email: string | null;
  membership_name: string | null;
  upcoming_bookings: number;
  credit_balance: number;
  prepaid_hours: number;
}

type Answer = { data: any; message: string | null };

// supabase.functions.invoke returns { error } rather than throwing; the
// server's reason is in the JSON body on error.context.
const callComplete = async (body: Record<string, unknown>): Promise<Answer> => {
  try {
    const { data, error } = await supabase.functions.invoke("complete-account-deletion", { body });
    if (!error) return { data, message: null };
    let parsed: any = null;
    try {
      parsed = await (error as any).context?.json?.();
    } catch {
      parsed = null;
    }
    return { data: null, message: parsed?.error ?? error.message ?? null };
  } catch (err) {
    return { data: null, message: err instanceof Error ? err.message : null };
  }
};

const formatHours = (n: number) => String(Number(n.toFixed(2)));

export function DeletionRequestsPanel() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<OpenRequest | null>(null);
  const [confirmWord, setConfirmWord] = useState("");
  const [serverError, setServerError] = useState<string | null>(null);
  const [isCompleting, setIsCompleting] = useState(false);
  const completingRef = useRef(false);

  const { data: requests = [] } = useQuery({
    queryKey: LIST_KEY,
    queryFn: async (): Promise<OpenRequest[]> => {
      const answer = await callComplete({ action: "list" });
      if (!answer.data?.success) throw new Error(answer.message || "Could not load deletion requests");
      return (answer.data.requests ?? []) as OpenRequest[];
    },
  });

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: LIST_KEY });
    queryClient.invalidateQueries({ queryKey: DELETION_REQUESTS_COUNT_KEY });
  };

  const openDialog = (request: OpenRequest) => {
    setSelected(request);
    setConfirmWord("");
    setServerError(null);
  };

  const complete = async () => {
    if (!selected || confirmWord !== CONFIRM_WORD || completingRef.current) return;
    completingRef.current = true;
    setIsCompleting(true);
    setServerError(null);
    const answer = await callComplete({ action: "complete", request_id: selected.id, confirm: CONFIRM_WORD });
    completingRef.current = false;
    setIsCompleting(false);
    refresh();
    if (answer.data?.success) {
      setSelected(null);
      toast({
        title: "Account deleted",
        description: answer.data.message || "The deletion request has been completed and the customer was emailed.",
      });
      return;
    }
    // Stopped: show the server's reason and keep the dialog open.
    setServerError(answer.message || "Something went wrong. Please try again.");
    setConfirmWord("");
  };

  // Shown only when there are open requests.
  if (requests.length === 0) return null;

  const now = Date.now();

  return (
    <>
      <Card className="border-destructive/40">
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Trash2 className="h-4 w-4 text-destructive" />
            Deletion requests
            <Badge variant="destructive">{requests.length}</Badge>
          </CardTitle>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Email</TableHead>
                <TableHead>Membership</TableHead>
                <TableHead>Asked on</TableHead>
                <TableHead>Due by</TableHead>
                <TableHead>Upcoming bookings</TableHead>
                <TableHead>Email to centre</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {requests.map((r) => {
                const overdue = new Date(r.due_at).getTime() < now;
                return (
                  <TableRow key={r.id}>
                    <TableCell className="font-medium">
                      {r.login_exists ? r.name || "No name" : "Login already removed"}
                      {r.status === "completing" && (
                        <Badge variant="outline" className="ml-2">
                          Partly done
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell>{r.email || "—"}</TableCell>
                    <TableCell>{r.membership_name || "None"}</TableCell>
                    <TableCell className="whitespace-nowrap">{formatBrisbane(r.requested_at)}</TableCell>
                    <TableCell className={`whitespace-nowrap ${overdue ? "text-destructive font-medium" : ""}`}>
                      {formatBrisbaneDate(r.due_at)}
                      {overdue && " (overdue)"}
                    </TableCell>
                    <TableCell>{r.upcoming_bookings}</TableCell>
                    <TableCell>
                      {r.email_sent ? "Sent" : <span className="text-destructive">Not sent</span>}
                    </TableCell>
                    <TableCell className="text-right">
                      <Button variant="destructive" size="sm" onClick={() => openDialog(r)}>
                        {r.status === "completing" ? "Finish deletion" : "Complete deletion"}
                      </Button>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Dialog open={!!selected} onOpenChange={(next) => !isCompleting && !next && setSelected(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Complete account deletion?</DialogTitle>
            <DialogDescription>
              {selected?.login_exists
                ? `${selected?.name || "This customer"}${selected?.email ? ` (${selected.email})` : ""}`
                : "This customer's login has already been removed another way."}
            </DialogDescription>
          </DialogHeader>

          {selected && (
            <div className="space-y-4">
              {selected.login_exists ? (
                <ul className="list-disc space-y-2 pl-5 text-sm">
                  {selected.upcoming_bookings > 0 && (
                    <li className="text-destructive font-medium">
                      {selected.upcoming_bookings} upcoming booking{selected.upcoming_bookings === 1 ? "" : "s"} will
                      block this. {selected.upcoming_bookings === 1 ? "It needs" : "They need"} to be used or cancelled
                      first.
                    </li>
                  )}
                  <li>
                    {selected.membership_name
                      ? `Their ${selected.membership_name} membership and its payments end now, with no refund.`
                      : "They have no paid membership. Any payments found in Stripe are still checked and ended."}
                  </li>
                  {(selected.credit_balance > 0 || selected.prepaid_hours > 0) && (
                    <li>
                      They lose ${selected.credit_balance.toFixed(2)} of unused credit and{" "}
                      {formatHours(selected.prepaid_hours)} unused prepaid hours.
                    </li>
                  )}
                  <li>
                    Their profile, saved cards, door codes, alerts and practice data are deleted. Payment and booking
                    records are kept without their name.
                  </li>
                  <li>They are emailed that it's done.</li>
                  <li className="font-medium">This can't be undone.</li>
                </ul>
              ) : (
                <p className="text-sm">The request will be marked completed. No email is sent.</p>
              )}

              <div className="space-y-2">
                <Label htmlFor="complete-deletion-confirm">Type {CONFIRM_WORD} to confirm</Label>
                <Input
                  id="complete-deletion-confirm"
                  autoComplete="off"
                  autoCapitalize="characters"
                  value={confirmWord}
                  onChange={(e) => setConfirmWord(e.target.value)}
                  disabled={isCompleting}
                />
              </div>

              {serverError && (
                <p role="alert" className="text-sm text-destructive">
                  {serverError}
                </p>
              )}
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setSelected(null)} disabled={isCompleting}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={complete} disabled={confirmWord !== CONFIRM_WORD || isCompleting}>
              {isCompleting && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Delete account
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
