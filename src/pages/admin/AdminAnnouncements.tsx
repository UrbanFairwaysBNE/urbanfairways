import { useState, useEffect, useRef } from "react";
import { AdminLayout } from "@/components/admin/AdminLayout";
import { useAdminAuth } from "@/hooks/useAdminAuth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import { Plus, Trash2, Edit, Bell, Loader2 } from "lucide-react";
import { format } from "date-fns";
import { getInvokeErrorMessage } from "@/lib/edge-function-error";

interface Announcement {
  id: string;
  title: string;
  content: string;
  created_at: string;
  is_active: boolean;
  expires_at: string | null;
}

interface PushResult {
  success?: boolean;
  total?: number;
  sent?: number;
  failed?: number;
  failures?: { platform: string; reason: string; count: number }[];
}

const pushPreview = (text: string) =>
  text.slice(0, 100) + (text.length > 100 ? "..." : "");

const failureReasons = (result: PushResult) =>
  (result.failures ?? [])
    .map((f) => `${f.platform === "android" ? "Android" : "iPhone"}: ${f.reason}${f.count > 1 ? ` (${f.count} phones)` : ""}`)
    .join("; ") || "Unknown error";

// supabase.functions.invoke returns { error } rather than throwing, so check it and
// read the function's JSON answer from error.context when there is one.
const invokePush = async (
  body: Record<string, unknown>,
): Promise<{ result: PushResult | null; error: string | null }> => {
  try {
    const { data, error } = await supabase.functions.invoke("send-push-notification", { body });
    if (error) return { result: null, error: await getInvokeErrorMessage(error) };
    if (!data || typeof data !== "object") return { result: null, error: "No answer from the alert service" };
    return { result: data as PushResult, error: null };
  } catch (err) {
    return { result: null, error: err instanceof Error ? err.message : String(err) };
  }
};

const AdminAnnouncements = () => {
  const { isAdmin, isLoading: authLoading } = useAdminAuth();
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [editingAnnouncement, setEditingAnnouncement] = useState<Announcement | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [confirmSendOpen, setConfirmSendOpen] = useState(false);
  // Guards against double presses before React re-renders the disabled buttons.
  const busyRef = useRef(false);

  // Form state
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [isActive, setIsActive] = useState(true);
  const [expiresAt, setExpiresAt] = useState("");

  useEffect(() => {
    if (isAdmin) {
      fetchAnnouncements();
    }
  }, [isAdmin]);

  const fetchAnnouncements = async () => {
    setIsLoading(true);
    const { data, error } = await supabase
      .from("announcements")
      .select("*")
      .order("created_at", { ascending: false });

    if (error) {
      toast.error("Failed to fetch announcements");
    } else {
      setAnnouncements(data || []);
    }
    setIsLoading(false);
  };

  const resetForm = () => {
    setTitle("");
    setContent("");
    setIsActive(true);
    setExpiresAt("");
    setEditingAnnouncement(null);
  };

  const openEditDialog = (announcement: Announcement) => {
    setEditingAnnouncement(announcement);
    setTitle(announcement.title);
    setContent(announcement.content);
    setIsActive(announcement.is_active);
    setExpiresAt(announcement.expires_at ? announcement.expires_at.slice(0, 16) : "");
    setIsDialogOpen(true);
  };

  // "Send test to me": alerts only the signed-in admin's own phones. Creates no announcement.
  const handleSendTest = async () => {
    if (!title.trim() || !content.trim()) {
      toast.error("Title and content are required");
      return;
    }
    if (busyRef.current) return;
    busyRef.current = true;
    setIsTesting(true);

    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        toast.error("Test alert failed: you are not signed in");
        return;
      }

      const { result, error } = await invokePush({
        title: title.trim(),
        body: pushPreview(content.trim()),
        user_ids: [user.id],
      });

      if (error || !result) {
        toast.error(`Test alert failed: ${error ?? "Unknown error"}`);
      } else if (!result.total) {
        toast.info(
          "No phone found. Open the app on your phone, sign in with this login and allow notifications.",
        );
      } else if (!result.sent) {
        toast.error(`Test alert failed: ${failureReasons(result)}`);
      } else if (result.failed) {
        toast.warning(
          `Test alert reached ${result.sent} of your ${result.total} phones. Not reached: ${failureReasons(result)}`,
        );
      } else {
        toast.success(`Test alert reached ${result.sent} of your phones`);
      }
    } finally {
      busyRef.current = false;
      setIsTesting(false);
    }
  };

  // The main button: edits save as before; a new active announcement asks first;
  // a new inactive one just saves and sends nothing.
  const handlePrimaryClick = () => {
    if (editingAnnouncement || !isActive) {
      handleSave(false);
      return;
    }
    if (!title.trim() || !content.trim()) {
      toast.error("Title and content are required");
      return;
    }
    setConfirmSendOpen(true);
  };

  const handleSave = async (sendAlert: boolean) => {
    if (!title.trim() || !content.trim()) {
      toast.error("Title and content are required");
      return;
    }
    if (busyRef.current) return;
    busyRef.current = true;

    setIsSaving(true);

    const announcementData = {
      title: title.trim(),
      content: content.trim(),
      is_active: isActive,
      expires_at: expiresAt ? new Date(expiresAt).toISOString() : null,
    };

    if (editingAnnouncement) {
      const { error } = await supabase
        .from("announcements")
        .update(announcementData)
        .eq("id", editingAnnouncement.id);

      if (error) {
        toast.error("Failed to update announcement");
      } else {
        toast.success("Announcement updated");
        setIsDialogOpen(false);
        resetForm();
        fetchAnnouncements();
      }
    } else {
      const { data: newAnnouncement, error } = await supabase
        .from("announcements")
        .insert(announcementData)
        .select()
        .single();

      if (error) {
        toast.error("Failed to create announcement");
      } else {
        if (!sendAlert || !announcementData.is_active) {
          toast.success("Announcement saved. No alert was sent.");
        } else {
          const { result, error: pushError } = await invokePush({
            title: announcementData.title,
            body: pushPreview(announcementData.content),
            audience: "everyone",
          });

          if (pushError || !result) {
            toast.warning(`Announcement created, but the alert failed: ${pushError ?? "Unknown error"}`);
          } else if (!result.total) {
            toast.success("Announcement created. No phones have the app yet, so no alert was sent.");
          } else if (!result.sent) {
            toast.warning(`Announcement created, but the alert failed: ${failureReasons(result)}`);
          } else if (result.failed) {
            toast.warning(
              `Announcement created. Alert reached ${result.sent} of ${result.total} phones. Not reached: ${failureReasons(result)}`,
            );
          } else {
            toast.success(`Announcement created. Alert reached ${result.sent} of ${result.total} phones.`);
          }
        }

        setIsDialogOpen(false);
        resetForm();
        fetchAnnouncements();
      }
    }

    busyRef.current = false;
    setIsSaving(false);
  };

  const handleDelete = async () => {
    if (!deleteId) return;

    const { error } = await supabase
      .from("announcements")
      .delete()
      .eq("id", deleteId);

    if (error) {
      toast.error("Failed to delete announcement");
    } else {
      toast.success("Announcement deleted");
      fetchAnnouncements();
    }
    setDeleteId(null);
  };

  const toggleActive = async (id: string, currentState: boolean) => {
    const { error } = await supabase
      .from("announcements")
      .update({ is_active: !currentState })
      .eq("id", id);

    if (error) {
      toast.error("Failed to update announcement");
    } else {
      fetchAnnouncements();
    }
  };

  if (authLoading) {
    return (
      <AdminLayout>
        <div className="flex items-center justify-center h-64">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
        </div>
      </AdminLayout>
    );
  }

  if (!isAdmin) {
    return null;
  }

  return (
    <AdminLayout>
      <div className="p-6 space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-display text-primary">ANNOUNCEMENTS</h1>
            <p className="text-muted-foreground">
              Send notifications to all customers in the portal
            </p>
          </div>
          <Dialog open={isDialogOpen} onOpenChange={(open) => {
            setIsDialogOpen(open);
            if (!open) resetForm();
          }}>
            <DialogTrigger asChild>
              <Button className="bg-accent hover:bg-accent/90">
                <Plus className="h-4 w-4 mr-2" />
                New Announcement
              </Button>
            </DialogTrigger>
            <DialogContent className="max-w-lg">
              <DialogHeader>
                <DialogTitle>
                  {editingAnnouncement ? "Edit Announcement" : "Create Announcement"}
                </DialogTitle>
              </DialogHeader>
              <div className="space-y-4 mt-4">
                <div className="space-y-2">
                  <Label htmlFor="title">Title</Label>
                  <Input
                    id="title"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="Announcement title"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="content">Content</Label>
                  <Textarea
                    id="content"
                    value={content}
                    onChange={(e) => setContent(e.target.value)}
                    placeholder="Announcement content..."
                    rows={4}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="expires">Expires At (optional)</Label>
                  <Input
                    id="expires"
                    type="datetime-local"
                    value={expiresAt}
                    onChange={(e) => setExpiresAt(e.target.value)}
                  />
                </div>
                <div className="flex items-center gap-2">
                  <Switch
                    id="active"
                    checked={isActive}
                    onCheckedChange={setIsActive}
                  />
                  <Label htmlFor="active">Active</Label>
                </div>
                <div className="flex flex-wrap justify-end gap-2 pt-4">
                  {!editingAnnouncement && (
                    <Button
                      variant="outline"
                      className="mr-auto"
                      onClick={handleSendTest}
                      disabled={isTesting || isSaving}
                    >
                      {isTesting && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                      Send test to me
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    onClick={() => {
                      setIsDialogOpen(false);
                      resetForm();
                    }}
                  >
                    Cancel
                  </Button>
                  <Button onClick={handlePrimaryClick} disabled={isSaving || isTesting}>
                    {isSaving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                    {editingAnnouncement ? "Update" : isActive ? "Create & Send" : "Save without sending"}
                  </Button>
                </div>
              </div>
            </DialogContent>
          </Dialog>
        </div>

        {isLoading ? (
          <div className="flex items-center justify-center py-12">
            <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
          </div>
        ) : announcements.length === 0 ? (
          <Card>
            <CardContent className="flex flex-col items-center justify-center py-12">
              <Bell className="h-12 w-12 text-muted-foreground mb-4" />
              <p className="text-muted-foreground">No announcements yet</p>
              <p className="text-sm text-muted-foreground">
                Create your first announcement to notify all customers
              </p>
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-4">
            {announcements.map((announcement) => (
              <Card key={announcement.id}>
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between">
                    <div className="flex items-center gap-3">
                      <CardTitle className="text-lg">{announcement.title}</CardTitle>
                      <Badge variant={announcement.is_active ? "default" : "secondary"}>
                        {announcement.is_active ? "Active" : "Inactive"}
                      </Badge>
                      {announcement.expires_at && new Date(announcement.expires_at) < new Date() && (
                        <Badge variant="destructive">Expired</Badge>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => openEditDialog(announcement)}
                      >
                        <Edit className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => setDeleteId(announcement.id)}
                      >
                        <Trash2 className="h-4 w-4 text-destructive" />
                      </Button>
                    </div>
                  </div>
                </CardHeader>
                <CardContent>
                  <p className="text-sm text-muted-foreground whitespace-pre-wrap">
                    {announcement.content}
                  </p>
                  <div className="flex items-center gap-4 mt-4 text-xs text-muted-foreground">
                    <span>Created: {format(new Date(announcement.created_at), "MMM d, yyyy h:mm a")}</span>
                    {announcement.expires_at && (
                      <span>Expires: {format(new Date(announcement.expires_at), "MMM d, yyyy h:mm a")}</span>
                    )}
                  </div>
                  <div className="mt-3">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => toggleActive(announcement.id, announcement.is_active)}
                    >
                      {announcement.is_active ? "Deactivate" : "Activate"}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </div>

      <AlertDialog open={!!deleteId} onOpenChange={() => setDeleteId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Announcement?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete this announcement. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleDelete} className="bg-destructive text-destructive-foreground">
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmSendOpen} onOpenChange={setConfirmSendOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Send to everyone?</AlertDialogTitle>
            <AlertDialogDescription>
              The announcement "{title.trim()}" will be shown in the portal and an alert will be
              sent to every customer phone with the app.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isSaving}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => handleSave(true)} disabled={isSaving}>
              Send to everyone
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AdminLayout>
  );
};

export default AdminAnnouncements;