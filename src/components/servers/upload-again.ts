import { toast } from "sonner";
import { offerAgain } from "@/components/backups/follow-job";

/**
 * The options of a toast `id` for uploads that stopped at the panel's full
 * disk, which keeps what arrived of them: a button to go on with them, and
 * one to let go of them. The toast goes with either.
 */
export function offerToGoOn(
  t: (key: string) => string,
  id: string,
  goOn: () => void,
  letGo: () => void,
) {
  return {
    id,
    ...offerAgain(
      {
        label: t("uploads.tryAgain"),
        onClick: () => {
          toast.dismiss(id);
          goOn();
        },
      },
      { label: t("uploads.discard"), onClick: letGo },
    ),
  };
}
